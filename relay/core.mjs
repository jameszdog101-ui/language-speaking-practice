import crypto from 'node:crypto';

export const DEFAULT_UPSTREAM_ORIGIN = 'https://generativelanguage.googleapis.com';
const GET_MODEL_PATH = /^\/v1beta\/models\/gemini-[a-z0-9][a-z0-9.-]{1,78}$/;
const POST_GENERATE_PATH = /^\/v1beta\/models\/gemini-[a-z0-9][a-z0-9.-]{1,78}:generateContent$/;
const API_KEY_PATTERN = /^(?:AQ\.)?[A-Za-z0-9_-]+$/;
export const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;
export const DEFAULT_GET_TIMEOUT_MS = 15_000;
export const DEFAULT_POST_TIMEOUT_MS = 150_000;

function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest();
}

function constantTimeMatch(provided, expected) {
  if (typeof provided !== 'string' || !provided) return false;
  return crypto.timingSafeEqual(sha256(provided), sha256(expected));
}

export function normalizeUpstreamOrigin(rawOrigin) {
  const value = String(rawOrigin || DEFAULT_UPSTREAM_ORIGIN).trim().replace(/\/+$/, '');
  const parsed = new URL(value);
  const isLocal = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLocal)) {
    throw new Error('GEMINI_UPSTREAM_ORIGIN must use HTTPS.');
  }
  if (parsed.username || parsed.password || (parsed.pathname !== '/' && parsed.pathname !== '') || parsed.search || parsed.hash) {
    throw new Error('GEMINI_UPSTREAM_ORIGIN must be a plain origin without path, query, or credentials.');
  }
  return parsed.origin;
}

export function allowedGeminiPath(method, rawPath, pathname) {
  if (rawPath !== pathname) return false;
  if (method === 'GET') return GET_MODEL_PATH.test(pathname);
  if (method === 'POST') return POST_GENERATE_PATH.test(pathname);
  return false;
}

function jsonReply(status, body, extraHeaders = {}) {
  return {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...extraHeaders,
    },
    body: Buffer.from(JSON.stringify(body)),
  };
}

function relayErrorReply(status, code, region) {
  return jsonReply(status, { relayError: code }, {
    'x-gemini-relay-error': code,
    ...(region ? { 'x-gemini-relay-region': region } : {}),
  });
}

export function createRelayCore(options = {}) {
  const secret = String(options.secret ?? process.env.GEMINI_RELAY_SECRET ?? '').trim();
  if (secret.length < 16) {
    throw new Error('GEMINI_RELAY_SECRET must be configured with at least 16 characters.');
  }
  const upstreamOrigin = normalizeUpstreamOrigin(options.upstreamOrigin ?? process.env.GEMINI_UPSTREAM_ORIGIN);
  const region = String(options.region ?? process.env.RELAY_REGION ?? process.env.VERCEL_REGION ?? '').trim().slice(0, 64);
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const maxBodyBytes = Number(options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES);
  const getTimeoutMs = Number(options.getTimeoutMs ?? DEFAULT_GET_TIMEOUT_MS);
  const postTimeoutMs = Number(options.postTimeoutMs ?? DEFAULT_POST_TIMEOUT_MS);

  async function handle({ method, rawPath, pathname, search = '', token = '', apiKey = '', readBody, signal }) {
    if (method === 'GET' && (pathname === '/health' || pathname === '/healthz') && !search) {
      return jsonReply(200, { ok: true, service: 'gemini-relay', region: region || null });
    }

    if (!constantTimeMatch(token.trim(), secret)) {
      return relayErrorReply(403, 'unauthorized', region);
    }

    if (search) {
      return relayErrorReply(400, 'invalid_request', region);
    }

    if (!allowedGeminiPath(method, rawPath, pathname)) {
      return relayErrorReply(404, 'not_found', region);
    }

    const cleanKey = apiKey.trim();
    if (cleanKey.length < 20 || cleanKey.length > 256 || !API_KEY_PATTERN.test(cleanKey)) {
      return relayErrorReply(400, 'missing_api_key', region);
    }

    let body;
    if (method === 'POST') {
      try {
        body = await readBody(maxBodyBytes);
      } catch (error) {
        return relayErrorReply(error.status || 400, error.code || 'invalid_request', region);
      }
      if (!body || !body.length) {
        return relayErrorReply(400, 'empty_body', region);
      }
    }

    const timeoutMs = method === 'POST' ? postTimeoutMs : getTimeoutMs;
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const combinedSignal = signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal;

    try {
      const upstream = await fetchImpl(upstreamOrigin + pathname, {
        method,
        redirect: 'manual',
        headers: {
          'x-goog-api-key': cleanKey,
          ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
        },
        body: method === 'POST' ? body : undefined,
        signal: combinedSignal,
      });

      const payload = Buffer.from(await upstream.arrayBuffer());
      const headers = {
        'content-type': upstream.headers.get('content-type') || 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      };
      const retryAfter = upstream.headers.get('retry-after');
      if (retryAfter !== null) headers['retry-after'] = retryAfter;
      if (region) headers['x-gemini-relay-region'] = region;

      return { status: upstream.status, headers, body: payload };
    } catch (error) {
      if (signal?.aborted) return null;
      const isTimeout = error?.name === 'TimeoutError' || error?.name === 'AbortError';
      return relayErrorReply(isTimeout ? 504 : 502, isTimeout ? 'upstream_timeout' : 'upstream_unreachable', region);
    }
  }

  return { handle, region, maxBodyBytes };
}
