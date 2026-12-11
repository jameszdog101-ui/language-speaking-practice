import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { createRelayCore } from './core.mjs';

async function readNodeBody(req, maxBytes) {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw Object.assign(new Error('Payload too large'), { status: 413, code: 'payload_too_large' });
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      throw Object.assign(new Error('Payload too large'), { status: 413, code: 'payload_too_large' });
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export function createRelayServer(options = {}) {
  const core = createRelayCore(options);

  const server = http.createServer(async (req, res) => {
    const rawUrl = req.url || '/';
    let url;
    try {
      url = new URL(rawUrl, 'http://relay.local');
    } catch {
      const payload = Buffer.from(JSON.stringify({ relayError: 'invalid_request' }));
      res.writeHead(400, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-gemini-relay-error': 'invalid_request',
        'content-length': payload.length,
      });
      res.end(payload);
      return;
    }

    const clientAbort = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) clientAbort.abort();
    };
    res.on('close', onClose);

    try {
      const reply = await core.handle({
        method: req.method || 'GET',
        rawPath: rawUrl.split('?')[0],
        pathname: url.pathname,
        search: url.search,
        token: typeof req.headers['x-relay-token'] === 'string' ? req.headers['x-relay-token'] : '',
        apiKey: typeof req.headers['x-goog-api-key'] === 'string' ? req.headers['x-goog-api-key'] : '',
        readBody: maxBytes => readNodeBody(req, maxBytes),
        signal: clientAbort.signal,
      });
      if (!reply || res.writableEnded || res.destroyed) return;
      res.writeHead(reply.status, { ...reply.headers, 'content-length': reply.body.length });
      res.end(reply.body);
    } finally {
      res.off('close', onClose);
    }
  });

  server.requestTimeout = 180_000;
  server.headersTimeout = 30_000;
  server.keepAliveTimeout = 65_000;
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT || 8080);
  const server = createRelayServer();
  server.listen(port, '0.0.0.0', () => {
    const region = process.env.RELAY_REGION || 'unspecified';
    console.log(`Gemini relay listening on :${port} (region=${region})`);
  });
  const shutdown = () => server.close(() => process.exit(0));
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
