import { createHash, randomBytes } from 'node:crypto';
import {
  PENDING_TTL_MS,
  SESSION_COOKIE,
  SESSION_MAX_AGE_S,
  deriveCookieKey,
  readCookie,
  sealCookie,
  serializeCookie,
  unsealCookie,
  type CookiePayload,
} from './session';

/**
 * Quire Drive token broker.
 *
 * A static page cannot keep an OAuth client secret, and Google only issues refresh tokens to
 * web clients that present one. This handler holds the secret, runs the authorization-code flow
 * (with PKCE and a browser-bound `state`), and trades the stored refresh token for short-lived
 * Drive access tokens. Notes never pass through here: the browser uploads straight to Drive.
 *
 *   GET  /api/health           liveness probe (used by the deploy smoke test)
 *   GET  /api/auth/start       begin consent, redirects to Google
 *   GET  /api/auth/callback    finish consent, sets the session cookie, redirects to the app
 *   POST /api/auth/disconnect  forget the session on this device
 *   GET  /api/drive/status     { connected }
 *   POST /api/drive/token      { accessToken, expiresIn }
 */

/** Only files Quire itself creates or opens; a non-sensitive scope. */
export const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
export const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';

/** Custom header the app sends on POSTs; cross-site pages cannot add it without a preflight. */
export const CSRF_HEADER = 'x-quire-csrf';

export interface ApiDeps {
  clientId: string;
  clientSecret: string;
  /** Exact origins the app is served from, e.g. `https://my-project.web.app`. */
  allowedOrigins: string[];
  /** Accept `http://localhost:*` and `http://127.0.0.1:*` (emulator only). */
  allowLocalhost: boolean;
  /** Mark the cookie `Secure` (off only for the http emulator). */
  secureCookies: boolean;
  authUrl: string;
  tokenUrl: string;
  fetch: typeof fetch;
  now: () => number;
  log: (level: 'info' | 'warn' | 'error', message: string, data?: Record<string, unknown>) => void;
}

export interface ApiRequest {
  method: string;
  path: string;
  query: Record<string, unknown>;
  headers: Record<string, string | string[] | undefined>;
}

export interface ApiResponse {
  status(code: number): ApiResponse;
  set(name: string, value: string): ApiResponse;
  json(body: unknown): unknown;
  redirect(status: number, url: string): unknown;
  end(): unknown;
}

type CallbackFailure =
  | 'access_denied'
  | 'state_missing'
  | 'state_mismatch'
  | 'expired'
  | 'exchange_failed'
  | 'no_refresh_token'
  | 'scope_missing';

function header(req: ApiRequest, name: string): string | undefined {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] : v;
}

function queryString(req: ApiRequest, name: string): string | undefined {
  const v = req.query[name];
  return typeof v === 'string' ? v : undefined;
}

function isLocalhostOrigin(origin: string): boolean {
  return /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?$/.test(origin);
}

function isAllowedOrigin(origin: string, deps: ApiDeps): boolean {
  if (deps.allowedOrigins.includes(origin)) return true;
  return deps.allowLocalhost && isLocalhostOrigin(origin);
}

/**
 * The public origin the browser used. Firebase Hosting forwards it as `X-Forwarded-Host`; the
 * value is only trusted after it matches the allow-list, so a forged header cannot steer the
 * OAuth redirect anywhere else.
 */
export function resolveRequestOrigin(req: ApiRequest, deps: ApiDeps): string | null {
  const rawHost = header(req, 'x-forwarded-host') ?? header(req, 'host');
  const host = rawHost?.split(',')[0]?.trim().toLowerCase();
  if (!host || !/^[a-z0-9.-]+(:\d{1,5})?$/.test(host)) return null;
  const https = `https://${host}`;
  if (isAllowedOrigin(https, deps)) return https;
  const http = `http://${host}`;
  if (isAllowedOrigin(http, deps)) return http;
  return null;
}

/** Same-origin absolute paths only, so `return` can never become an open redirect. */
export function sanitizeReturnPath(value: string | undefined): string {
  if (!value || value.length > 512) return '/';
  if (!/^\/(?![/\\])[\x21-\x7e]*$/.test(value) || value.includes('\\')) return '/';
  return value;
}

function withQueryParams(path: string, params: Record<string, string>): string {
  const hashAt = path.indexOf('#');
  const base = hashAt >= 0 ? path.slice(0, hashAt) : path;
  const qs = new URLSearchParams(params).toString();
  return `${base}${base.includes('?') ? '&' : '?'}${qs}`;
}

function redirectUri(origin: string): string {
  return `${origin}/api/auth/callback`;
}

function pkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

interface GoogleTokenResponse {
  access_token?: string;
  expires_in?: number;
  refresh_token?: string;
  scope?: string;
  error?: string;
}

async function postToken(
  deps: ApiDeps,
  form: Record<string, string>
): Promise<{ ok: boolean; status: number; body: GoogleTokenResponse }> {
  const resp = await deps.fetch(deps.tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({
      ...form,
      client_id: deps.clientId,
      client_secret: deps.clientSecret,
    }).toString(),
  });
  let body: GoogleTokenResponse = {};
  try {
    body = (await resp.json()) as GoogleTokenResponse;
  } catch {
    // Non-JSON error page; fall through with an empty body.
  }
  return { ok: resp.ok, status: resp.status, body };
}

export function createApiHandler(getDeps: () => ApiDeps) {
  return async function handle(req: ApiRequest, res: ApiResponse): Promise<void> {
    const deps = getDeps();
    res.set('Cache-Control', 'private, no-store');
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Referrer-Policy', 'no-referrer');

    const route = req.path.replace(/^\/api(?=\/|$)/, '').replace(/\/+$/, '') || '/';
    const method = req.method.toUpperCase();

    if (route === '/health' && method === 'GET') {
      res.status(200).json({ ok: true, configured: Boolean(deps.clientId && deps.clientSecret) });
      return;
    }

    if (!deps.clientId || !deps.clientSecret) {
      deps.log('error', 'Drive broker is missing its OAuth client ID or secret');
      res.status(503).json({ error: 'not_configured' });
      return;
    }

    const key = deriveCookieKey(deps.clientSecret);
    const current = unsealCookie(readCookie(header(req, 'cookie'), SESSION_COOKIE), key);

    const setCookie = (payload: CookiePayload | null) => {
      if (payload && (payload.s || payload.p)) {
        const maxAge = payload.s ? SESSION_MAX_AGE_S : Math.ceil(PENDING_TTL_MS / 1000);
        res.set('Set-Cookie', serializeCookie(sealCookie(payload, key), maxAge, deps.secureCookies));
      } else {
        res.set('Set-Cookie', serializeCookie('', 0, deps.secureCookies));
      }
    };

    /** State-changing calls must come from the app itself. */
    const rejectCrossSite = (): boolean => {
      const origin = header(req, 'origin');
      const fetchSite = header(req, 'sec-fetch-site');
      const ok =
        header(req, CSRF_HEADER) === '1' &&
        (!origin || isAllowedOrigin(origin, deps)) &&
        (!fetchSite || fetchSite === 'same-origin');
      if (!ok) res.status(403).json({ error: 'forbidden' });
      return !ok;
    };

    if (route === '/auth/start' && method === 'GET') {
      const origin = resolveRequestOrigin(req, deps);
      if (!origin) {
        deps.log('warn', 'Auth start from an origin that is not allow-listed', {
          host: header(req, 'x-forwarded-host') ?? header(req, 'host'),
        });
        res.status(403).json({ error: 'origin_not_allowed' });
        return;
      }
      const state = randomBytes(24).toString('base64url');
      const verifier = randomBytes(32).toString('base64url');
      setCookie({
        v: 1,
        s: current?.s,
        p: {
          state,
          verifier,
          returnTo: sanitizeReturnPath(queryString(req, 'return')),
          origin,
          exp: deps.now() + PENDING_TTL_MS,
        },
      });
      const params = new URLSearchParams({
        client_id: deps.clientId,
        redirect_uri: redirectUri(origin),
        response_type: 'code',
        scope: DRIVE_SCOPE,
        access_type: 'offline',
        // Google only returns a refresh token when consent is shown.
        prompt: 'consent',
        state,
        code_challenge: pkceChallenge(verifier),
        code_challenge_method: 'S256',
      });
      res.redirect(302, `${deps.authUrl}?${params.toString()}`);
      return;
    }

    if (route === '/auth/callback' && method === 'GET') {
      const pending = current?.p;
      const fallbackOrigin = resolveRequestOrigin(req, deps);
      const origin =
        pending && isAllowedOrigin(pending.origin, deps) ? pending.origin : fallbackOrigin;
      if (!origin) {
        res.status(403).json({ error: 'origin_not_allowed' });
        return;
      }
      const returnTo = sanitizeReturnPath(pending?.returnTo);
      const fail = (reason: CallbackFailure) => {
        // Drop the pending handshake but keep any session that was already connected.
        setCookie(current?.s ? { v: 1, s: current.s } : null);
        res.redirect(302, origin + withQueryParams(returnTo, { drive: 'error', reason }));
      };

      if (!pending) return fail('state_missing');
      if (pending.exp < deps.now()) return fail('expired');
      const state = queryString(req, 'state');
      if (!state || state !== pending.state) return fail('state_mismatch');
      if (queryString(req, 'error')) return fail('access_denied');
      const code = queryString(req, 'code');
      if (!code) return fail('access_denied');

      let exchange;
      try {
        exchange = await postToken(deps, {
          grant_type: 'authorization_code',
          code,
          redirect_uri: redirectUri(pending.origin),
          code_verifier: pending.verifier,
        });
      } catch (err) {
        deps.log('error', 'Token exchange request failed', { message: String(err) });
        return fail('exchange_failed');
      }
      if (!exchange.ok) {
        deps.log('error', 'Google rejected the authorization code', {
          status: exchange.status,
          error: exchange.body.error,
        });
        return fail('exchange_failed');
      }
      if (!exchange.body.refresh_token) return fail('no_refresh_token');
      if (!(exchange.body.scope ?? '').split(' ').includes(DRIVE_SCOPE)) {
        return fail('scope_missing');
      }

      setCookie({ v: 1, s: { rt: exchange.body.refresh_token, iat: deps.now() } });
      res.redirect(302, origin + withQueryParams(returnTo, { drive: 'connected' }));
      return;
    }

    if (route === '/auth/disconnect' && method === 'POST') {
      if (rejectCrossSite()) return;
      setCookie(null);
      res.status(200).json({ connected: false });
      return;
    }

    if (route === '/drive/status' && method === 'GET') {
      res.status(200).json({ connected: Boolean(current?.s) });
      return;
    }

    if (route === '/drive/token' && method === 'POST') {
      if (rejectCrossSite()) return;
      const session = current?.s;
      if (!session) {
        res.status(401).json({ error: 'not_connected' });
        return;
      }
      let refreshed;
      try {
        refreshed = await postToken(deps, {
          grant_type: 'refresh_token',
          refresh_token: session.rt,
        });
      } catch (err) {
        deps.log('error', 'Token refresh request failed', { message: String(err) });
        res.status(502).json({ error: 'google_unreachable' });
        return;
      }
      if (!refreshed.ok || !refreshed.body.access_token) {
        if (refreshed.body.error === 'invalid_grant') {
          // Access was revoked or the token expired: the user has to consent again.
          setCookie(null);
          res.status(401).json({ error: 'reauth_required' });
          return;
        }
        deps.log('error', 'Google rejected the refresh token request', {
          status: refreshed.status,
          error: refreshed.body.error,
        });
        res.status(502).json({ error: 'refresh_failed' });
        return;
      }
      // Slide the cookie lifetime so an actively used device stays connected.
      setCookie({ v: 1, s: session });
      res.status(200).json({
        accessToken: refreshed.body.access_token,
        expiresIn: refreshed.body.expires_in ?? 3600,
      });
      return;
    }

    res.status(404).json({ error: 'not_found' });
  };
}
