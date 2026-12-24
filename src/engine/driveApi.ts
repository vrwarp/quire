/**
 * Google Drive access for the Firebase-hosted build.
 *
 * Two halves:
 *  - the same-origin token broker (`/api/*`, a Cloud Function) that holds the OAuth client
 *    secret and hands out short-lived access tokens, and
 *  - a small Drive v3 REST client that talks to Google directly from the browser, so note
 *    data never passes through the broker.
 *
 * Quire asks only for the `drive.file` scope: it can see the files it created and nothing else.
 */

/** True only in builds made with `VITE_DRIVE_BACKUP=1` (the Firebase Hosting deploy). */
export const DRIVE_BACKUP_ENABLED: boolean = import.meta.env.VITE_DRIVE_BACKUP === '1';

/** Set on the legacy GitHub Pages build to point people at the new home. */
export const MOVED_TO_URL: string = String(import.meta.env.VITE_MOVED_TO_URL ?? '').trim();

const API_BASE = '/api';
const DRIVE_FILES = 'https://www.googleapis.com/drive/v3/files';
const DRIVE_UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';
const DRIVE_ABOUT = 'https://www.googleapis.com/drive/v3/about';
const CSRF_HEADERS = { 'X-Quire-CSRF': '1' };

export const FOLDER_MIME = 'application/vnd.google-apps.folder';
const FILE_FIELDS = 'id,name,mimeType,size,modifiedTime,parents,appProperties';

/** Files at or below this size go up in one multipart request; larger ones are chunked. */
export const MULTIPART_LIMIT_BYTES = 4 * 1024 * 1024;
/** Resumable chunk size; Drive requires a multiple of 256 KiB. */
export const RESUMABLE_CHUNK_BYTES = 8 * 1024 * 1024;

type FetchLike = typeof fetch;

/** The broker has no usable session: the user has to connect (or reconnect) Google Drive. */
export class DriveAuthError extends Error {
  readonly code: 'not_connected' | 'reauth_required';
  constructor(code: 'not_connected' | 'reauth_required') {
    super(
      code === 'reauth_required'
        ? 'Google Drive access expired or was revoked. Reconnect to resume backups.'
        : 'Google Drive is not connected.'
    );
    this.name = 'DriveAuthError';
    this.code = code;
  }
}

export class DriveHttpError extends Error {
  readonly status: number;
  /** Google's machine-readable reason, e.g. `storageQuotaExceeded`. */
  readonly reason: string | null;
  constructor(status: number, reason: string | null, message: string) {
    super(message);
    this.name = 'DriveHttpError';
    this.status = status;
    this.reason = reason;
  }
}

export interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  size?: number;
  modifiedTime?: string;
  parents?: string[];
  appProperties?: Record<string, string>;
}

export interface DriveUploadRequest {
  /** Existing file to overwrite; omitted to create a new one. */
  fileId?: string;
  name: string;
  /** Parent folder, only used when creating. */
  parentId?: string;
  mimeType: string;
  /** A `null` value removes that property from an existing file. */
  appProperties: Record<string, string | null>;
  data: Uint8Array;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/* ----------------------------------------------------------------------------
   Token broker
   -------------------------------------------------------------------------- */

export interface DriveBrokerStatus {
  connected: boolean;
}

export async function fetchBrokerStatus(fetchImpl: FetchLike = fetch): Promise<DriveBrokerStatus> {
  const resp = await fetchImpl(`${API_BASE}/drive/status`, { cache: 'no-store' });
  if (!resp.ok) throw new DriveHttpError(resp.status, null, `Drive status check failed (${resp.status})`);
  const body = (await resp.json()) as { connected?: unknown };
  return { connected: body.connected === true };
}

export async function disconnectBroker(fetchImpl: FetchLike = fetch): Promise<void> {
  const resp = await fetchImpl(`${API_BASE}/auth/disconnect`, {
    method: 'POST',
    headers: CSRF_HEADERS,
  });
  if (!resp.ok) throw new DriveHttpError(resp.status, null, `Disconnect failed (${resp.status})`);
}

/** Full-page redirect into Google's consent screen (popups are unreliable in iPad Home Screen apps). */
export function buildConnectUrl(returnPath: string): string {
  return `${API_BASE}/auth/start?return=${encodeURIComponent(returnPath)}`;
}

export type TokenProvider = (forceRefresh?: boolean) => Promise<string>;

/**
 * Caches the access token in memory until shortly before it expires and collapses concurrent
 * refreshes into one broker call.
 */
export function createTokenProvider(
  fetchImpl: FetchLike = fetch,
  now: () => number = Date.now
): TokenProvider {
  let cached: { token: string; expiresAt: number } | null = null;
  let inflight: Promise<string> | null = null;

  const refresh = async (): Promise<string> => {
    const resp = await fetchImpl(`${API_BASE}/drive/token`, {
      method: 'POST',
      headers: CSRF_HEADERS,
      cache: 'no-store',
    });
    if (resp.status === 401) {
      cached = null;
      const body = (await resp.json().catch(() => ({}))) as { error?: string };
      throw new DriveAuthError(body.error === 'reauth_required' ? 'reauth_required' : 'not_connected');
    }
    if (!resp.ok) {
      throw new DriveHttpError(resp.status, null, `Could not get a Drive access token (${resp.status})`);
    }
    const body = (await resp.json()) as { accessToken?: string; expiresIn?: number };
    if (!body.accessToken) throw new DriveHttpError(502, null, 'Token broker returned no access token');
    const lifetimeMs = Math.max(60, (body.expiresIn ?? 3600) - 120) * 1000;
    cached = { token: body.accessToken, expiresAt: now() + lifetimeMs };
    return body.accessToken;
  };

  return (forceRefresh = false) => {
    if (!forceRefresh && cached && cached.expiresAt > now()) return Promise.resolve(cached.token);
    if (!inflight) {
      inflight = refresh().finally(() => {
        inflight = null;
      });
    }
    return inflight;
  };
}

/* ----------------------------------------------------------------------------
   Drive v3 REST client
   -------------------------------------------------------------------------- */

interface GoogleErrorBody {
  error?: { message?: string; errors?: Array<{ reason?: string }> };
}

const RETRYABLE_REASONS = new Set(['rateLimitExceeded', 'userRateLimitExceeded', 'backendError']);

function normalizeFile(raw: Record<string, unknown>): DriveFile {
  return {
    id: String(raw.id),
    name: String(raw.name ?? ''),
    mimeType: String(raw.mimeType ?? ''),
    size: raw.size !== undefined ? Number(raw.size) : undefined,
    modifiedTime: typeof raw.modifiedTime === 'string' ? raw.modifiedTime : undefined,
    parents: Array.isArray(raw.parents) ? (raw.parents as string[]) : undefined,
    appProperties: (raw.appProperties as Record<string, string> | undefined) ?? undefined,
  };
}

export interface DriveClientOptions {
  getToken: TokenProvider;
  fetch?: FetchLike;
  /** Injected in tests to skip real backoff delays. */
  sleep?: (ms: number) => Promise<void>;
  maxAttempts?: number;
}

export class DriveClient {
  private readonly getToken: TokenProvider;
  private readonly fetchImpl: FetchLike;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly maxAttempts: number;

  constructor(options: DriveClientOptions) {
    this.getToken = options.getToken;
    this.fetchImpl = options.fetch ?? ((...args) => fetch(...args));
    this.sleep = options.sleep ?? sleep;
    this.maxAttempts = options.maxAttempts ?? 4;
  }

  /**
   * Authorized request with one forced token refresh on 401 and exponential backoff on
   * rate limits, 5xx and dropped connections. Returns the raw response for 2xx and 308.
   */
  private async request(url: string, init: RequestInit = {}, okStatuses: number[] = []): Promise<Response> {
    let refreshedToken = false;
    let lastError: unknown = null;
    for (let attempt = 0; attempt < this.maxAttempts; attempt++) {
      if (attempt > 0) await this.sleep(Math.min(8000, 400 * 2 ** attempt) + Math.random() * 250);
      const token = await this.getToken();
      let resp: Response;
      try {
        resp = await this.fetchImpl(url, {
          ...init,
          headers: { ...(init.headers as Record<string, string> | undefined), Authorization: `Bearer ${token}` },
        });
      } catch (err) {
        lastError = err;
        continue;
      }
      if (resp.ok || okStatuses.includes(resp.status)) return resp;

      if (resp.status === 401 && !refreshedToken) {
        refreshedToken = true;
        await this.getToken(true);
        attempt--;
        continue;
      }

      const body = (await resp.json().catch(() => ({}))) as GoogleErrorBody;
      const reason = body.error?.errors?.[0]?.reason ?? null;
      const message = body.error?.message ?? `Google Drive request failed (${resp.status})`;
      const retryable =
        resp.status === 429 || resp.status >= 500 || (resp.status === 403 && RETRYABLE_REASONS.has(reason ?? ''));
      lastError = new DriveHttpError(resp.status, reason, message);
      if (!retryable) throw lastError;
    }
    throw lastError instanceof Error ? lastError : new Error('Google Drive request failed');
  }

  /** Every non-trashed file or folder Quire created in this Drive. */
  async listAppFiles(): Promise<DriveFile[]> {
    const files: DriveFile[] = [];
    let pageToken: string | undefined;
    do {
      const params = new URLSearchParams({
        q: "appProperties has { key='quire' and value='1' } and trashed = false",
        spaces: 'drive',
        pageSize: '1000',
        fields: `nextPageToken,files(${FILE_FIELDS})`,
      });
      if (pageToken) params.set('pageToken', pageToken);
      const resp = await this.request(`${DRIVE_FILES}?${params.toString()}`);
      const body = (await resp.json()) as { nextPageToken?: string; files?: Array<Record<string, unknown>> };
      for (const f of body.files ?? []) files.push(normalizeFile(f));
      pageToken = body.nextPageToken;
    } while (pageToken);
    return files;
  }

  async createFolder(
    name: string,
    parentId: string | null,
    appProperties: Record<string, string>
  ): Promise<DriveFile> {
    const resp = await this.request(`${DRIVE_FILES}?fields=${encodeURIComponent(FILE_FIELDS)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=UTF-8' },
      body: JSON.stringify({
        name,
        mimeType: FOLDER_MIME,
        appProperties,
        ...(parentId ? { parents: [parentId] } : {}),
      }),
    });
    return normalizeFile((await resp.json()) as Record<string, unknown>);
  }

  /** Creates or overwrites a file, choosing multipart or chunked resumable upload by size. */
  async upload(req: DriveUploadRequest): Promise<DriveFile> {
    const metadata: Record<string, unknown> = {
      name: req.name,
      mimeType: req.mimeType,
      appProperties: req.appProperties,
    };
    if (!req.fileId && req.parentId) metadata.parents = [req.parentId];
    return req.data.byteLength <= MULTIPART_LIMIT_BYTES
      ? this.uploadMultipart(req, metadata)
      : this.uploadResumable(req, metadata);
  }

  private async uploadMultipart(req: DriveUploadRequest, metadata: Record<string, unknown>): Promise<DriveFile> {
    const boundary = `quire_${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
    const head =
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n` +
      `${JSON.stringify(metadata)}\r\n--${boundary}\r\nContent-Type: ${req.mimeType}\r\n\r\n`;
    const body = new Blob([head, req.data as BlobPart, `\r\n--${boundary}--`]);
    const target = req.fileId ? `${DRIVE_UPLOAD}/${encodeURIComponent(req.fileId)}` : DRIVE_UPLOAD;
    const resp = await this.request(
      `${target}?uploadType=multipart&fields=${encodeURIComponent(FILE_FIELDS)}`,
      {
        method: req.fileId ? 'PATCH' : 'POST',
        headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
        body,
      }
    );
    return normalizeFile((await resp.json()) as Record<string, unknown>);
  }

  private async uploadResumable(req: DriveUploadRequest, metadata: Record<string, unknown>): Promise<DriveFile> {
    const total = req.data.byteLength;
    const target = req.fileId ? `${DRIVE_UPLOAD}/${encodeURIComponent(req.fileId)}` : DRIVE_UPLOAD;
    const start = await this.request(
      `${target}?uploadType=resumable&fields=${encodeURIComponent(FILE_FIELDS)}`,
      {
        method: req.fileId ? 'PATCH' : 'POST',
        headers: {
          'Content-Type': 'application/json; charset=UTF-8',
          'X-Upload-Content-Type': req.mimeType,
          'X-Upload-Content-Length': String(total),
        },
        body: JSON.stringify(metadata),
      }
    );
    // `Location` is the documented session URI; the upload id header is the same value when a
    // browser's CORS exposure list leaves `Location` unreadable.
    const uploadId = start.headers.get('X-GUploader-UploadID');
    const sessionUri =
      start.headers.get('Location') ??
      (uploadId
        ? `${target}?uploadType=resumable&upload_id=${encodeURIComponent(uploadId)}&fields=${encodeURIComponent(FILE_FIELDS)}`
        : null);
    if (!sessionUri) throw new DriveHttpError(502, null, 'Google Drive did not return an upload session');

    let offset = 0;
    while (offset < total) {
      const end = Math.min(offset + RESUMABLE_CHUNK_BYTES, total);
      const resp = await this.request(
        sessionUri,
        {
          method: 'PUT',
          headers: { 'Content-Range': `bytes ${offset}-${end - 1}/${total}` },
          body: req.data.subarray(offset, end) as BodyInit,
        },
        [308]
      );
      if (resp.status === 308) {
        // "Resume Incomplete": Google reports the last byte it has stored.
        const range = /bytes=0-(\d+)/.exec(resp.headers.get('Range') ?? '');
        offset = range ? Number(range[1]) + 1 : end;
        continue;
      }
      return normalizeFile((await resp.json()) as Record<string, unknown>);
    }
    throw new DriveHttpError(502, null, 'Google Drive upload ended without a file');
  }

  async download(fileId: string): Promise<Uint8Array> {
    const resp = await this.request(`${DRIVE_FILES}/${encodeURIComponent(fileId)}?alt=media`);
    return new Uint8Array(await resp.arrayBuffer());
  }

  /** Moves a file to the Drive trash (recoverable for 30 days) rather than deleting it. */
  async trash(fileId: string): Promise<void> {
    await this.request(`${DRIVE_FILES}/${encodeURIComponent(fileId)}?fields=id`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json; charset=UTF-8' },
      body: JSON.stringify({ trashed: true }),
    });
  }

  /** The Google account that granted access, for the "Connected as" label. */
  async accountEmail(): Promise<string | null> {
    const resp = await this.request(`${DRIVE_ABOUT}?fields=${encodeURIComponent('user(emailAddress)')}`);
    const body = (await resp.json()) as { user?: { emailAddress?: string } };
    return body.user?.emailAddress ?? null;
  }
}
