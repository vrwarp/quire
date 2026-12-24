import { onRequest } from 'firebase-functions/v2/https';
import { defineSecret, defineString } from 'firebase-functions/params';
import * as logger from 'firebase-functions/logger';
import { GOOGLE_AUTH_URL, GOOGLE_TOKEN_URL, createApiHandler, type ApiDeps } from './handler';

/** OAuth 2.0 Web client ID (not secret). Set from `functions/.env` at deploy time. */
const CLIENT_ID = defineString('GOOGLE_OAUTH_CLIENT_ID');
/** Extra origins the app is served from (comma-separated), e.g. a custom domain. */
const APP_ORIGINS = defineString('APP_ORIGINS', { default: '' });
/** OAuth 2.0 client secret, stored in Secret Manager. */
const CLIENT_SECRET = defineSecret('GOOGLE_OAUTH_CLIENT_SECRET');

const IS_EMULATOR = process.env.FUNCTIONS_EMULATOR === 'true';

function projectId(): string | undefined {
  if (process.env.GCLOUD_PROJECT) return process.env.GCLOUD_PROJECT;
  try {
    return (JSON.parse(process.env.FIREBASE_CONFIG ?? '{}') as { projectId?: string }).projectId;
  } catch {
    return undefined;
  }
}

function allowedOrigins(): string[] {
  const origins = new Set<string>();
  const pid = projectId();
  if (pid) {
    origins.add(`https://${pid}.web.app`);
    origins.add(`https://${pid}.firebaseapp.com`);
  }
  for (const raw of APP_ORIGINS.value().split(',')) {
    const origin = raw.trim().replace(/\/+$/, '');
    if (origin) origins.add(origin);
  }
  return [...origins];
}

function deps(): ApiDeps {
  return {
    clientId: CLIENT_ID.value().trim(),
    clientSecret: CLIENT_SECRET.value().trim(),
    allowedOrigins: allowedOrigins(),
    allowLocalhost: IS_EMULATOR,
    secureCookies: !IS_EMULATOR,
    // The Google endpoints can only be redirected to a stand-in under the local emulator.
    authUrl: (IS_EMULATOR && process.env.QUIRE_TEST_GOOGLE_AUTH_URL) || GOOGLE_AUTH_URL,
    tokenUrl: (IS_EMULATOR && process.env.QUIRE_TEST_GOOGLE_TOKEN_URL) || GOOGLE_TOKEN_URL,
    fetch: globalThis.fetch,
    now: Date.now,
    log: (level, message, data) => logger[level](message, data ?? {}),
  };
}

const handle = createApiHandler(deps);

export const api = onRequest(
  {
    region: 'us-central1',
    secrets: [CLIENT_SECRET],
    invoker: 'public',
    cors: false,
    memory: '256MiB',
    timeoutSeconds: 30,
    maxInstances: 5,
  },
  async (req, res) => {
    try {
      await handle(req, res);
    } catch (err) {
      logger.error('Unhandled Drive broker error', { message: String(err) });
      if (!res.headersSent) res.status(500).json({ error: 'internal' });
    }
  }
);
