import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, readFile, readdir } from 'node:fs/promises';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { createRelayServer } from '../relay/server.mjs';
import { geminiSettings, generateVocabulary, resolveGeminiEndpoint, sealKey } from '../worker/gemini.mjs';

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolve(`http://127.0.0.1:${address.port}`);
    });
  });
}

function close(server) {
  return new Promise(resolve => server.close(() => resolve()));
}

test('resolveGeminiEndpoint validates direct mode and relay URL/secret rules', () => {
  assert.deepEqual(resolveGeminiEndpoint({}), {
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    headers: {},
    usingRelay: false,
  });

  const secret = 'relay_secret_0123456789abcdef';
  assert.deepEqual(resolveGeminiEndpoint({
    GEMINI_RELAY_URL: 'https://relay.example.com/',
    GEMINI_RELAY_SECRET: secret,
  }), {
    baseUrl: 'https://relay.example.com/v1beta',
    headers: { 'x-relay-token': secret },
    usingRelay: true,
  });

  assert.deepEqual(resolveGeminiEndpoint({
    GEMINI_RELAY_URL: 'https://relay.example.com/v1beta/',
    GEMINI_RELAY_SECRET: secret,
  }), {
    baseUrl: 'https://relay.example.com/v1beta',
    headers: { 'x-relay-token': secret },
    usingRelay: true,
  });

  assert.equal(
    resolveGeminiEndpoint({ GEMINI_RELAY_URL: 'http://127.0.0.1:8080', GEMINI_RELAY_SECRET: secret }).baseUrl,
    'http://127.0.0.1:8080/v1beta',
  );

  assert.throws(() => resolveGeminiEndpoint({ GEMINI_RELAY_URL: 'http://relay.example.com', GEMINI_RELAY_SECRET: secret }), /HTTPS/);
  assert.throws(() => resolveGeminiEndpoint({ GEMINI_RELAY_URL: 'https://relay.example.com?x=1', GEMINI_RELAY_SECRET: secret }), /查詢參數/);
  assert.throws(() => resolveGeminiEndpoint({ GEMINI_RELAY_URL: 'https://relay.example.com', GEMINI_RELAY_SECRET: 'too-short' }), /GEMINI_RELAY_SECRET/);
});

test('relay server enforces token auth, strict path allowlist, header isolation, and retry-after passthrough', async () => {
  const secret = 'relay_test_secret_0123456789abcdef';
  const apiKey = 'AQ.TEST_relay_key_00000001';
  const upstreamCalls = [];

  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    upstreamCalls.push({
      method: req.method,
      url: req.url,
      headers: req.headers,
      body: Buffer.concat(chunks).toString('utf8'),
    });
    if (req.url === '/v1beta/models/gemini-3.6-flash') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ supportedGenerationMethods: ['generateContent'] }));
      return;
    }
    if (req.url === '/v1beta/models/gemini-3.6-flash:generateContent') {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '3' });
      res.end(JSON.stringify({ error: { message: 'rate limited' } }));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'not found' } }));
  });

  const upstreamOrigin = await listen(upstream);
  const relay = createRelayServer({
    secret,
    upstreamOrigin,
    region: 'us-central1',
    maxBodyBytes: 256,
  });
  const relayOrigin = await listen(relay);

  try {
    const health = await fetch(relayOrigin + '/health');
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true, service: 'gemini-relay', region: 'us-central1' });

    const healthz = await fetch(relayOrigin + '/healthz');
    assert.equal(healthz.status, 200);
    assert.deepEqual(await healthz.json(), { ok: true, service: 'gemini-relay', region: 'us-central1' });

    const unauth = await fetch(relayOrigin + '/v1beta/models/gemini-3.6-flash', {
      headers: { 'x-goog-api-key': apiKey },
    });
    assert.equal(unauth.status, 403);
    assert.equal(unauth.headers.get('x-gemini-relay-error'), 'unauthorized');

    const badPath = await fetch(relayOrigin + '/v1beta/models', {
      headers: { 'x-relay-token': secret, 'x-goog-api-key': apiKey },
    });
    assert.equal(badPath.status, 404);
    assert.equal(badPath.headers.get('x-gemini-relay-error'), 'not_found');

    const withQuery = await fetch(relayOrigin + '/v1beta/models/gemini-3.6-flash?key=leak', {
      headers: { 'x-relay-token': secret, 'x-goog-api-key': apiKey },
    });
    assert.equal(withQuery.status, 400);
    assert.equal(withQuery.headers.get('x-gemini-relay-error'), 'invalid_request');

    const badKey = await fetch(relayOrigin + '/v1beta/models/gemini-3.6-flash', {
      headers: { 'x-relay-token': secret, 'x-goog-api-key': 'short' },
    });
    assert.equal(badKey.status, 400);
    assert.equal(badKey.headers.get('x-gemini-relay-error'), 'missing_api_key');

    const oversized = await fetch(relayOrigin + '/v1beta/models/gemini-3.6-flash:generateContent', {
      method: 'POST',
      headers: { 'x-relay-token': secret, 'x-goog-api-key': apiKey, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'x'.repeat(400) }),
    });
    assert.equal(oversized.status, 413);
    assert.equal(oversized.headers.get('x-gemini-relay-error'), 'payload_too_large');
    assert.equal(upstreamCalls.length, 0);

    const okGet = await fetch(relayOrigin + '/v1beta/models/gemini-3.6-flash', {
      headers: {
        'x-relay-token': secret,
        'x-goog-api-key': apiKey,
        cookie: 'session=secret',
        'x-forwarded-for': '1.2.3.4',
        referer: 'https://example.com/',
      },
    });
    assert.equal(okGet.status, 200);
    assert.equal(okGet.headers.get('x-gemini-relay-region'), 'us-central1');
    assert.equal(okGet.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await okGet.json(), { supportedGenerationMethods: ['generateContent'] });
    assert.equal(upstreamCalls.length, 1);
    assert.equal(upstreamCalls[0].headers['x-goog-api-key'], apiKey);
    assert.equal(upstreamCalls[0].headers['x-relay-token'], undefined);
    assert.equal(upstreamCalls[0].headers['cookie'], undefined);
    assert.equal(upstreamCalls[0].headers['x-forwarded-for'], undefined);
    assert.equal(upstreamCalls[0].headers['referer'], undefined);

    const rateLimited = await fetch(relayOrigin + '/v1beta/models/gemini-3.6-flash:generateContent', {
      method: 'POST',
      headers: { 'x-relay-token': secret, 'x-goog-api-key': apiKey, 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [] }),
    });
    assert.equal(rateLimited.status, 429);
    assert.equal(rateLimited.headers.get('retry-after'), '3');
    assert.equal(rateLimited.headers.get('x-gemini-relay-region'), 'us-central1');
  } finally {
    await close(relay);
    await close(upstream);
  }
});

test('Worker distinguishes Cloudflare colo geo-block, relay auth failure, and Cloud Run IAM 403', async () => {
  const env = {
    GEMINI_ENCRYPTION_KEY: 'e'.repeat(64),
    DB: {
      prepare() {
        return {
          bind() {
            return {
              async first() { return null; },
            };
          },
        };
      },
    },
  };
  const helpers = {
    response: (body, status = 200) => ({ status, body }),
    fail: (error, status = 400) => ({ status, body: { error } }),
    bodyJson: async req => req.payload,
  };
  const teacher = { id: 't1' };
  const apiKey = 'AQ.TEST_geo_error_key_0001';

  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => Response.json(
      { error: { code: 400, status: 'FAILED_PRECONDITION', message: 'User location is not supported for the API use.' } },
      { status: 400 },
    );
    const hkgRes = await geminiSettings(
      { method: 'POST', cf: { colo: 'HKG' }, payload: { apiKey, model: 'gemini-3.6-flash' } },
      env,
      teacher,
      helpers,
      true,
    );
    assert.equal(hkgRes.status, 422);
    assert.match(hkgRes.body.error, /HKG/);
    assert.match(hkgRes.body.error, /中繼站/);

    const relayEnv = {
      ...env,
      GEMINI_RELAY_URL: 'https://relay.example.com',
      GEMINI_RELAY_SECRET: 'relay_secret_0123456789abcdef',
    };

    globalThis.fetch = async () => new Response(JSON.stringify({ relayError: 'unauthorized' }), {
      status: 403,
      headers: { 'content-type': 'application/json', 'x-gemini-relay-error': 'unauthorized' },
    });
    const badRelaySecret = await geminiSettings(
      { method: 'POST', cf: { colo: 'HKG' }, payload: { apiKey, model: 'gemini-3.6-flash' } },
      relayEnv,
      teacher,
      helpers,
      true,
    );
    assert.equal(badRelaySecret.status, 422);
    assert.match(badRelaySecret.body.error, /Gemini 中繼站驗證失敗/);
    assert.doesNotMatch(badRelaySecret.body.error, /Google 無法驗證/);

    globalThis.fetch = async () => new Response('<html>Forbidden</html>', {
      status: 403,
      headers: { 'content-type': 'text/html' },
    });
    const cloudRunIam = await geminiSettings(
      { method: 'POST', cf: { colo: 'HKG' }, payload: { apiKey, model: 'gemini-3.6-flash' } },
      relayEnv,
      teacher,
      helpers,
      true,
    );
    assert.equal(cloudRunIam.status, 422);
    assert.match(cloudRunIam.body.error, /無法通過 Gemini 中繼站存取權限檢查/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Worker + VocabularyWorkflow route all Gemini traffic through the fixed-region relay', { timeout: 60000 }, async () => {
  await mkdir('.wrangler/tests', { recursive: true });
  await build({
    entryPoints: ['worker/entry.mjs'],
    outfile: '.wrangler/tests/worker-relay.mjs',
    bundle: true,
    format: 'esm',
    platform: 'browser',
    external: ['cloudflare:*'],
    logLevel: 'silent',
  });

  const relaySecret = 'e2e_relay_secret_0123456789abcdef';
  const geminiKey = 'AQ.TEST_e2e_relay_key_0001';
  const upstreamHits = [];

  const mockGoogle = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bodyText = Buffer.concat(chunks).toString('utf8');
    upstreamHits.push({ method: req.method, url: req.url, apiKey: req.headers['x-goog-api-key'] });
    if (req.method === 'GET' && req.url === '/v1beta/models/gemini-3.6-flash') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ supportedGenerationMethods: ['generateContent'] }));
      return;
    }
    if (req.method === 'POST' && req.url === '/v1beta/models/gemini-3.6-flash:generateContent') {
      const body = JSON.parse(bodyText);
      const input = JSON.parse(body.contents[0].parts[0].text);
      const result = {
        questions: input.questions.map(q => ({
          id: q.id,
          incompleteTokens: [],
          cards: q.tokens.map(([index, word]) => ({
            startToken: index,
            endToken: index,
            reuseId: '',
            exceptionReason: '',
            pronunciation: `[${word.toLowerCase()}]`,
            partOfSpeech: '名詞',
            baseForm: word,
            wordFamily: [],
            verbForms: [],
            meaning: `${word} 意思`,
            usage: `Use ${word}.`,
            usageZh: `使用 ${word}。`,
            examples: [
              { sentence: `One ${word}.`, translation: `一個 ${word}。` },
              { sentence: `Two ${word}.`, translation: `兩個 ${word}。` },
              { sentence: `Three ${word}.`, translation: `三個 ${word}。` },
            ],
            similar: [],
          })),
        })),
      };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(result) }] } }],
      }));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'not found' } }));
  });

  const mockGoogleOrigin = await listen(mockGoogle);
  const relay = createRelayServer({
    secret: relaySecret,
    upstreamOrigin: mockGoogleOrigin,
    region: 'us-central1',
  });
  const relayOrigin = await listen(relay);

  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    scriptPath: '.wrangler/tests/worker-relay.mjs',
    compatibilityDate: '2026-10-13',
    d1Databases: ['DB'],
    r2Buckets: ['AUDIO'],
    bindings: {
      GEMINI_ENCRYPTION_KEY: 'c'.repeat(64),
      GEMINI_RELAY_URL: relayOrigin,
      GEMINI_RELAY_SECRET: relaySecret,
      OWNER_EMAIL: 'owner@test.example',
    },
    workflows: { VOCABULARY_WORKFLOW: { name: 'test-relay-vocabulary', className: 'VocabularyWorkflow' } },
    outboundService: async request => {
      const target = new URL(request.url);
      assert.equal(target.origin, relayOrigin, 'Worker must call relay instead of calling Google directly');
      assert.equal(request.headers.get('x-relay-token'), relaySecret);
      const init = {
        method: request.method,
        headers: Object.fromEntries(request.headers.entries()),
        redirect: 'manual',
      };
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        init.body = await request.arrayBuffer();
      }
      const res = await fetch(request.url, init);
      return new Response(await res.arrayBuffer(), { status: res.status, headers: res.headers });
    },
  }));

  try {
    const db = await mf.getD1Database('DB');
    for (const file of (await readdir('migrations')).filter(name => name.endsWith('.sql')).sort()) {
      const sql = await readFile('migrations/' + file, 'utf8');
      const statements = sql.matchAll(/\s*(CREATE TRIGGER[\s\S]+?\bEND\s*;|[^;]+;)/gi);
      for (const [, statement] of statements) await db.prepare(statement).run();
    }

    const healthRes = await mf.dispatchFetch('https://app.test/api/health');
    assert.equal(healthRes.status, 200);
    assert.equal((await healthRes.json()).geminiRelay, true);

    const sha = async s => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))), b => b.toString(16).padStart(2, '0')).join('');
    await db.prepare('INSERT INTO teachers(id,email,display_name,password_hash,password_salt,created_at) VALUES(?,?,?,?,?,?)')
      .bind('t1', 'owner@test.example', 'Owner', 'unused', 'unused', new Date().toISOString()).run();
    await db.prepare('INSERT INTO teacher_sessions(token_hash,teacher_id,expires_at,created_at) VALUES(?,?,?,?)')
      .bind(await sha('relay-teacher-session'), 't1', '2099-01-01T00:00:00.000Z', new Date().toISOString()).run();
    const teacherCookie = 'teacher_session=relay-teacher-session';

    const checkRes = await mf.dispatchFetch('https://app.test/api/teacher/gemini/check', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: teacherCookie, origin: 'https://app.test' },
      body: JSON.stringify({ apiKey: geminiKey, model: 'gemini-3.6-flash' }),
    });
    assert.equal(checkRes.status, 200);
    assert.deepEqual(await checkRes.json(), { ok: true, model: 'gemini-3.6-flash' });

    const saveRes = await mf.dispatchFetch('https://app.test/api/teacher/gemini', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie: teacherCookie, origin: 'https://app.test' },
      body: JSON.stringify({ apiKey: geminiKey, model: 'gemini-3.6-flash', effort: 'default' }),
    });
    assert.equal(saveRes.status, 200);

    const createRes = await mf.dispatchFetch('https://app.test/api/assignments', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: teacherCookie, origin: 'https://app.test' },
      body: JSON.stringify({
        title: 'Relay Workflow Test',
        language: 'en',
        identityMode: 'name_only',
        cefr: 'A2',
        maxAttempts: 2,
        recordingSeconds: 120,
        generateOnPublish: true,
        creationKey: crypto.randomUUID(),
        sentences: [{ text: 'Hello world.', pinyin: '' }],
      }),
    });
    const created = await createRes.json();
    assert.equal(createRes.status, 201, JSON.stringify(created));
    assert.equal(created.publicationState, 'draft');

    const publishRes = await mf.dispatchFetch(`https://app.test/api/teacher/assignments/${created.id}/publish`, {
      method: 'POST',
      headers: { cookie: teacherCookie, origin: 'https://app.test' },
    });
    assert.equal(publishRes.status, 202);

    let status;
    for (let i = 0; i < 60; i++) {
      const poll = await mf.dispatchFetch(`https://app.test/api/teacher/assignments/${created.id}/vocabulary`, {
        headers: { cookie: teacherCookie },
      });
      status = await poll.json();
      if (!status.generating) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.equal(status.generating, false);
    assert.equal(status.error, null);
    assert.equal(status.ready, true);
    assert.equal(upstreamHits.length, 2);
    assert.equal(upstreamHits[0].method, 'GET');
    assert.equal(upstreamHits[1].method, 'POST');
    assert.equal(upstreamHits[1].apiKey, geminiKey);

    // Direct unit check that generateVocabulary also uses the relay when env has GEMINI_RELAY_URL.
    const sealed = await sealKey({ GEMINI_ENCRYPTION_KEY: 'c'.repeat(64) }, 't1', geminiKey);
    const unitEnv = {
      GEMINI_ENCRYPTION_KEY: 'c'.repeat(64),
      GEMINI_RELAY_URL: relayOrigin,
      GEMINI_RELAY_SECRET: relaySecret,
      DB: {
        prepare() {
          return {
            bind() {
              return {
                async first() { return { key_ciphertext: sealed, model: 'gemini-3.6-flash', effort: 'default' }; },
              };
            },
          };
        },
      },
    };
    const directVocab = await generateVocabulary(
      unitEnv,
      't1',
      { language: 'en', cefr: 'A2', chunk_size: 'small' },
      [{ id: 'q1', text: 'Good morning.' }],
    );
    assert.equal(directVocab.length, 1);
    assert.equal(directVocab[0].cards.length, 2);
    assert.equal(upstreamHits.length, 3);
  } finally {
    await mf.dispose();
    await close(relay);
    await close(mockGoogle);
  }
});
