import { describe, expect, it } from 'vitest';
import {
  CSRF_HEADER,
  DRIVE_SCOPE,
  createApiHandler,
  resolveRequestOrigin,
  sanitizeReturnPath,
  type ApiDeps,
  type ApiRequest,
  type ApiResponse,
} from '../src/handler';
import { deriveCookieKey, sealCookie, unsealCookie, type CookiePayload } from '../src/session';

const ORIGIN = 'https://quire-test.web.app';
const SECRET = 'test-client-secret';
const KEY = deriveCookieKey(SECRET);

interface Captured {
  status: number;
  headers: Record<string, string>;
  body: unknown;
  redirect: string | null;
}

function makeRes(): { res: ApiResponse; out: Captured } {
  const out: Captured = { status: 200, headers: {}, body: undefined, redirect: null };
  const res: ApiResponse = {
    status(code) {
      out.status = code;
      return res;
    },
    set(name, value) {
      out.headers[name.toLowerCase()] = value;
      return res;
    },
    json(body) {
      out.body = body;
      return undefined;
    },
    redirect(status, url) {
      out.status = status;
      out.redirect = url;
      return undefined;
    },
    end() {
      return undefined;
    },
  };
  return { res, out };
}

function makeReq(
  method: string,
  path: string,
  opts: { query?: Record<string, string>; headers?: Record<string, string>; cookie?: string } = {}
): ApiRequest {
  return {
    method,
    path,
    query: opts.query ?? {},
    headers: {
      'x-forwarded-host': 'quire-test.web.app',
      ...(opts.cookie ? { cookie: `__session=${opts.cookie}` } : {}),
      ...opts.headers,
    },
  };
}

type TokenReply = { status: number; body: Record<string, unknown> };

function makeDeps(reply?: TokenReply | Error, overrides: Partial<ApiDeps> = {}) {
  const calls: Array<Record<string, string>> = [];
  let now = 1_700_000_000_000;
  const deps: ApiDeps = {
    clientId: 'client-id.apps.googleusercontent.com',
    clientSecret: SECRET,
    allowedOrigins: [ORIGIN],
    allowLocalhost: false,
    secureCookies: true,
    authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    fetch: (async (_url: unknown, init?: { body?: unknown }) => {
      calls.push(Object.fromEntries(new URLSearchParams(String(init?.body ?? ''))));
      if (reply instanceof Error) throw reply;
      const r = reply ?? { status: 500, body: {} };
      return new Response(JSON.stringify(r.body), { status: r.status });
    }) as unknown as typeof fetch,
    now: () => now,
    log: () => {},
    ...overrides,
  };
  return {
    deps,
    calls,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

function cookieFrom(out: Captured): string {
  const header = out.headers['set-cookie'];
  expect(header).toBeTruthy();
  return header.split(';')[0].slice('__session='.length);
}

function payloadFrom(out: Captured): CookiePayload | null {
  return unsealCookie(cookieFrom(out), KEY);
}

async function run(deps: ApiDeps, req: ApiRequest): Promise<Captured> {
  const { res, out } = makeRes();
  await createApiHandler(() => deps)(req, res);
  return out;
}

/** Runs /auth/start and returns the pending cookie plus the state Google would echo back. */
async function startFlow(deps: ApiDeps, cookie?: string, returnTo = '/') {
  const out = await run(
    deps,
    makeReq('GET', '/api/auth/start', { query: { return: returnTo }, cookie })
  );
  const url = new URL(out.redirect!);
  return { out, url, cookie: cookieFrom(out), state: url.searchParams.get('state')! };
}

describe('health and routing', () => {
  it('answers the health probe without credentials', async () => {
    const { deps } = makeDeps(undefined, { clientId: '', clientSecret: '' });
    const out = await run(deps, makeReq('GET', '/api/health'));
    expect(out.status).toBe(200);
    expect(out.body).toEqual({ ok: true, configured: false });
    expect(out.headers['cache-control']).toBe('private, no-store');
  });

  it('reports 503 on other routes until the OAuth client is configured', async () => {
    const { deps } = makeDeps(undefined, { clientSecret: '' });
    const out = await run(deps, makeReq('GET', '/api/drive/status'));
    expect(out.status).toBe(503);
  });

  it('also serves paths without the /api prefix and 404s unknown routes', async () => {
    const { deps } = makeDeps();
    expect((await run(deps, makeReq('GET', '/drive/status'))).body).toEqual({ connected: false });
    expect((await run(deps, makeReq('GET', '/api/nope'))).status).toBe(404);
    expect((await run(deps, makeReq('POST', '/api/drive/status'))).status).toBe(404);
  });
});

describe('GET /auth/start', () => {
  it('redirects to Google with offline access, PKCE and a browser-bound state', async () => {
    const { deps } = makeDeps();
    const { out, url, state } = await startFlow(deps, undefined, '/?note=abc');
    expect(out.status).toBe(302);
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(url.searchParams.get('redirect_uri')).toBe(`${ORIGIN}/api/auth/callback`);
    expect(url.searchParams.get('scope')).toBe(DRIVE_SCOPE);
    expect(url.searchParams.get('access_type')).toBe('offline');
    expect(url.searchParams.get('prompt')).toBe('consent');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('code_challenge')).toMatch(/^[\w-]{43}$/);

    const payload = payloadFrom(out)!;
    expect(payload.p?.state).toBe(state);
    expect(payload.p?.returnTo).toBe('/?note=abc');
    expect(payload.p?.origin).toBe(ORIGIN);
    const setCookie = out.headers['set-cookie'];
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('Secure');
    expect(setCookie).toContain('SameSite=Lax');
    expect(setCookie).toContain('Path=/api');
  });

  it('refuses hosts that are not allow-listed', async () => {
    const { deps } = makeDeps();
    const out = await run(
      deps,
      makeReq('GET', '/api/auth/start', { headers: { 'x-forwarded-host': 'evil.example' } })
    );
    expect(out.status).toBe(403);
    expect(out.redirect).toBeNull();
  });

  it('keeps an existing session while a reconnect is pending', async () => {
    const { deps } = makeDeps();
    const existing = sealCookie({ v: 1, s: { rt: 'old-refresh', iat: 1 } }, KEY);
    const { out } = await startFlow(deps, existing);
    expect(payloadFrom(out)?.s?.rt).toBe('old-refresh');
  });
});

describe('GET /auth/callback', () => {
  const granted: TokenReply = {
    status: 200,
    body: { access_token: 'at', expires_in: 3599, refresh_token: 'rt-1', scope: DRIVE_SCOPE },
  };

  it('exchanges the code and stores the refresh token in the sealed cookie', async () => {
    const { deps, calls } = makeDeps(granted);
    const { cookie, state } = await startFlow(deps, undefined, '/?a=1');
    const out = await run(
      deps,
      makeReq('GET', '/api/auth/callback', { query: { code: 'auth-code', state }, cookie })
    );
    expect(out.redirect).toBe(`${ORIGIN}/?a=1&drive=connected`);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      grant_type: 'authorization_code',
      code: 'auth-code',
      redirect_uri: `${ORIGIN}/api/auth/callback`,
      client_secret: SECRET,
    });
    expect(calls[0].code_verifier).toMatch(/^[\w-]{43}$/);
    const payload = payloadFrom(out)!;
    expect(payload.s?.rt).toBe('rt-1');
    expect(payload.p).toBeUndefined();
    // The refresh token never appears in the cookie in the clear.
    expect(out.headers['set-cookie']).not.toContain('rt-1');
  });

  it('rejects a callback with no pending cookie (login CSRF)', async () => {
    const { deps, calls } = makeDeps(granted);
    const out = await run(
      deps,
      makeReq('GET', '/api/auth/callback', { query: { code: 'attacker-code', state: 'x' } })
    );
    expect(out.redirect).toBe(`${ORIGIN}/?drive=error&reason=state_missing`);
    expect(calls).toHaveLength(0);
  });

  it('rejects a mismatched state without calling Google', async () => {
    const { deps, calls } = makeDeps(granted);
    const { cookie } = await startFlow(deps);
    const out = await run(
      deps,
      makeReq('GET', '/api/auth/callback', { query: { code: 'c', state: 'forged' }, cookie })
    );
    expect(out.redirect).toContain('reason=state_mismatch');
    expect(calls).toHaveLength(0);
  });

  it('rejects an expired handshake', async () => {
    const { deps, advance } = makeDeps(granted);
    const { cookie, state } = await startFlow(deps);
    advance(11 * 60 * 1000);
    const out = await run(
      deps,
      makeReq('GET', '/api/auth/callback', { query: { code: 'c', state }, cookie })
    );
    expect(out.redirect).toContain('reason=expired');
  });

  it('reports a declined consent and keeps the previous session', async () => {
    const { deps } = makeDeps(granted);
    const existing = sealCookie({ v: 1, s: { rt: 'old-refresh', iat: 1 } }, KEY);
    const { cookie, state } = await startFlow(deps, existing);
    const out = await run(
      deps,
      makeReq('GET', '/api/auth/callback', { query: { error: 'access_denied', state }, cookie })
    );
    expect(out.redirect).toContain('reason=access_denied');
    const payload = payloadFrom(out)!;
    expect(payload.s?.rt).toBe('old-refresh');
    expect(payload.p).toBeUndefined();
  });

  it('fails when Google returns no refresh token, the wrong scope, or an error', async () => {
    for (const [reply, reason] of [
      [{ status: 200, body: { access_token: 'at', scope: DRIVE_SCOPE } }, 'no_refresh_token'],
      [{ status: 200, body: { access_token: 'at', refresh_token: 'r', scope: 'email' } }, 'scope_missing'],
      [{ status: 400, body: { error: 'invalid_grant' } }, 'exchange_failed'],
      [new Error('network down'), 'exchange_failed'],
    ] as Array<[TokenReply | Error, string]>) {
      const { deps } = makeDeps(reply);
      const { cookie, state } = await startFlow(deps);
      const out = await run(
        deps,
        makeReq('GET', '/api/auth/callback', { query: { code: 'c', state }, cookie })
      );
      expect(out.redirect).toContain(`reason=${reason}`);
      expect(out.headers['set-cookie']).toContain('Max-Age=0');
    }
  });
});

describe('POST /drive/token', () => {
  const session = sealCookie({ v: 1, s: { rt: 'rt-1', iat: 1 } }, KEY);
  const csrf = { [CSRF_HEADER]: '1' };

  it('returns a fresh access token and renews the cookie', async () => {
    const { deps, calls } = makeDeps({ status: 200, body: { access_token: 'at-9', expires_in: 3599 } });
    const out = await run(deps, makeReq('POST', '/api/drive/token', { cookie: session, headers: csrf }));
    expect(out.status).toBe(200);
    expect(out.body).toEqual({ accessToken: 'at-9', expiresIn: 3599 });
    expect(calls[0]).toMatchObject({ grant_type: 'refresh_token', refresh_token: 'rt-1' });
    expect(payloadFrom(out)?.s?.rt).toBe('rt-1');
  });

  it('requires the CSRF header and a same-origin caller', async () => {
    const { deps, calls } = makeDeps({ status: 200, body: { access_token: 'at' } });
    const noHeader = await run(deps, makeReq('POST', '/api/drive/token', { cookie: session }));
    expect(noHeader.status).toBe(403);
    const foreign = await run(
      deps,
      makeReq('POST', '/api/drive/token', {
        cookie: session,
        headers: { ...csrf, origin: 'https://evil.example' },
      })
    );
    expect(foreign.status).toBe(403);
    const crossSite = await run(
      deps,
      makeReq('POST', '/api/drive/token', {
        cookie: session,
        headers: { ...csrf, 'sec-fetch-site': 'cross-site' },
      })
    );
    expect(crossSite.status).toBe(403);
    expect(calls).toHaveLength(0);
  });

  it('answers 401 when not connected or when the cookie was tampered with', async () => {
    const { deps } = makeDeps();
    const none = await run(deps, makeReq('POST', '/api/drive/token', { headers: csrf }));
    expect(none.status).toBe(401);
    expect(none.body).toEqual({ error: 'not_connected' });
    const tampered = `${session.slice(0, -2)}${session.endsWith('AA') ? 'BB' : 'AA'}`;
    const bad = await run(deps, makeReq('POST', '/api/drive/token', { cookie: tampered, headers: csrf }));
    expect(bad.status).toBe(401);
  });

  it('clears the session when Google says the grant was revoked', async () => {
    const { deps } = makeDeps({ status: 400, body: { error: 'invalid_grant' } });
    const out = await run(deps, makeReq('POST', '/api/drive/token', { cookie: session, headers: csrf }));
    expect(out.status).toBe(401);
    expect(out.body).toEqual({ error: 'reauth_required' });
    expect(out.headers['set-cookie']).toContain('Max-Age=0');
  });

  it('keeps the session on transient Google failures', async () => {
    for (const reply of [{ status: 503, body: {} }, new Error('timeout')] as Array<TokenReply | Error>) {
      const { deps } = makeDeps(reply);
      const out = await run(deps, makeReq('POST', '/api/drive/token', { cookie: session, headers: csrf }));
      expect(out.status).toBe(502);
      expect(out.headers['set-cookie']).toBeUndefined();
    }
  });
});

describe('status and disconnect', () => {
  it('reports the connection state and forgets it on disconnect', async () => {
    const { deps } = makeDeps();
    const session = sealCookie({ v: 1, s: { rt: 'rt-1', iat: 1 } }, KEY);
    expect((await run(deps, makeReq('GET', '/api/drive/status', { cookie: session }))).body).toEqual({
      connected: true,
    });
    const blocked = await run(deps, makeReq('POST', '/api/auth/disconnect', { cookie: session }));
    expect(blocked.status).toBe(403);
    const out = await run(
      deps,
      makeReq('POST', '/api/auth/disconnect', { cookie: session, headers: { [CSRF_HEADER]: '1' } })
    );
    expect(out.body).toEqual({ connected: false });
    expect(out.headers['set-cookie']).toContain('Max-Age=0');
  });

  it('ignores a cookie sealed with a different client secret', async () => {
    const { deps } = makeDeps();
    const foreign = sealCookie({ v: 1, s: { rt: 'x', iat: 1 } }, deriveCookieKey('other-secret'));
    expect((await run(deps, makeReq('GET', '/api/drive/status', { cookie: foreign }))).body).toEqual({
      connected: false,
    });
  });
});

describe('helpers', () => {
  it('only accepts same-origin return paths', () => {
    expect(sanitizeReturnPath('/')).toBe('/');
    expect(sanitizeReturnPath('/?note=1#top')).toBe('/?note=1#top');
    for (const bad of ['//evil.example', '/\\evil.example', 'https://evil.example', 'x', '', '/a b', undefined]) {
      expect(sanitizeReturnPath(bad)).toBe('/');
    }
    expect(sanitizeReturnPath(`/${'a'.repeat(600)}`)).toBe('/');
  });

  it('resolves the public origin from the forwarded host, localhost only when allowed', () => {
    const { deps } = makeDeps();
    expect(resolveRequestOrigin(makeReq('GET', '/'), deps)).toBe(ORIGIN);
    const local = makeReq('GET', '/', { headers: { 'x-forwarded-host': 'localhost:5000' } });
    expect(resolveRequestOrigin(local, deps)).toBeNull();
    expect(resolveRequestOrigin(local, { ...deps, allowLocalhost: true })).toBe('http://localhost:5000');
    const junk = makeReq('GET', '/', { headers: { 'x-forwarded-host': 'a b/c' } });
    expect(resolveRequestOrigin(junk, deps)).toBeNull();
  });
});
