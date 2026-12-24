import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';

/**
 * Sealed `__session` cookie.
 *
 * Firebase Hosting strips every cookie except `__session` before it forwards a request to a
 * function, so the pending OAuth handshake and the connected Drive session share that one cookie.
 * The payload is AES-256-GCM encrypted with a key derived from the OAuth client secret, which
 * only this function can read. The browser holds ciphertext it cannot open (HttpOnly) and that
 * is useless without the secret, so no database is needed to keep the refresh token.
 */

export const SESSION_COOKIE = '__session';

/** How long the user has to finish Google's consent screen. */
export const PENDING_TTL_MS = 10 * 60 * 1000;
/** Browsers cap cookie lifetime at about 400 days; renewed on every token refresh. */
export const SESSION_MAX_AGE_S = 400 * 24 * 60 * 60;

export interface PendingAuth {
  /** OAuth `state`, compared on callback to stop login CSRF. */
  state: string;
  /** PKCE code verifier. */
  verifier: string;
  /** Same-origin path to return to after the callback. */
  returnTo: string;
  /** Origin the flow started on; fixes the redirect URI for the code exchange. */
  origin: string;
  /** Expiry, epoch ms. */
  exp: number;
}

export interface DriveSession {
  /** Google OAuth refresh token. */
  rt: string;
  /** Connected at, epoch ms. */
  iat: number;
}

export interface CookiePayload {
  v: 1;
  s?: DriveSession;
  p?: PendingAuth;
}

const IV_BYTES = 12;
const TAG_BYTES = 16;

export function deriveCookieKey(clientSecret: string): Buffer {
  return Buffer.from(
    hkdfSync('sha256', clientSecret, 'quire-drive-session', 'cookie-v1', 32)
  );
}

export function sealCookie(payload: CookiePayload, key: Buffer): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url');
}

/** Returns null for anything that is missing, tampered with, or sealed with another key. */
export function unsealCookie(value: string | undefined, key: Buffer): CookiePayload | null {
  if (!value) return null;
  try {
    const raw = Buffer.from(value, 'base64url');
    if (raw.length <= IV_BYTES + TAG_BYTES) return null;
    const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, IV_BYTES));
    decipher.setAuthTag(raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
    const text = Buffer.concat([
      decipher.update(raw.subarray(IV_BYTES + TAG_BYTES)),
      decipher.final(),
    ]).toString('utf8');
    const parsed = JSON.parse(text) as CookiePayload;
    if (!parsed || parsed.v !== 1) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function readCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}

export function serializeCookie(value: string, maxAgeS: number, secure: boolean): string {
  const attrs = [
    `${SESSION_COOKIE}=${value}`,
    'Path=/api',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeS}`,
  ];
  if (secure) attrs.push('Secure');
  return attrs.join('; ');
}
