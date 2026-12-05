import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { generateVocabulary, mergeVocabularyOutputs, parseBatchCount, planVocabularyBatches, sealKey, wordTokens } from '../worker/gemini.mjs';
import { lexiconWrites, loadLexiconCards } from '../worker/learning.mjs';
import { countQuestionWords, suggestVocabularyTiers } from '../public/teacher-tools.js';

function makeMockCard(word, index) {
  return {
    startToken: index,
    endToken: index,
    exceptionReason: '',
    pronunciation: `[${word.toLowerCase()}]`,
    partOfSpeech: '名詞',
    baseForm: word,
    wordFamily: [],
    verbForms: [],
    meaning: `${word} 的中文意思`,
    usage: `Use "${word}" in context.`,
    usageZh: `在語境中使用 ${word}。`,
    examples: [
      { sentence: `This is ${word} one.`, translation: `這是第一個 ${word}。` },
      { sentence: `This is ${word} two.`, translation: `這是第二個 ${word}。` },
      { sentence: `This is ${word} three.`, translation: `這是第三個 ${word}。` },
    ],
    similar: [],
  };
}

test('planVocabularyBatches splits multi-page English assignments and long questions into safe batches', () => {
  const pages = Array.from({ length: 10 }, (_, index) => ({
    id: `q${index + 1}`,
    text: `However page ${index + 1} is not cheap. The toy itself costs parents NT$3,500 today.`,
  }));
  const batches = planVocabularyBatches({ language: 'en' }, pages);
  assert.ok(batches.length >= 4, `expected >= 4 batches, got ${batches.length}`);
  for (const batch of batches) {
    assert.ok(batch.length <= 3);
    const totalTokens = batch.reduce((sum, slice) => sum + slice.tokens.length, 0);
    assert.ok(totalTokens <= 35, `batch token count ${totalTokens} exceeded 35`);
  }
  const coveredQuestionIds = batches.flat().map(slice => slice.questionId);
  assert.deepEqual(coveredQuestionIds, pages.map(page => page.id));

  const longQuestion = {
    id: 'long-1',
    text: Array.from({ length: 6 }, (_, index) =>
      `Sentence ${index + 1} explains how Edward talks with his special AI friend every single afternoon.`
    ).join(' '),
  };
  const longBatches = planVocabularyBatches({ language: 'en' }, [longQuestion]);
  assert.ok(longBatches.length >= 2, 'long question should be split across multiple batches');
  const slices = longBatches.flat();
  const reconstructedTokens = slices.flatMap(slice =>
    slice.tokens.map(token => ({
      text: token.text,
      start: token.start + slice.offset,
      end: token.end + slice.offset,
    }))
  );
  assert.deepEqual(reconstructedTokens, wordTokens(longQuestion.text, 'en'));
  for (const slice of slices) {
    for (const token of slice.tokens) {
      assert.equal(longQuestion.text.slice(token.start + slice.offset, token.end + slice.offset), token.text);
    }
  }
});

test('generateVocabulary completes all pages across batches and retries dropped questions', async () => {
  const encryptionKey = 'b'.repeat(64);
  const env = { GEMINI_ENCRYPTION_KEY: encryptionKey };
  const sealed = await sealKey(env, 'teacher-1', 'AQ.TEST_batch_key_000000001');
  env.DB = {
    prepare() {
      return {
        bind() {
          return {
            async first() {
              return { key_ciphertext: sealed, model: 'gemini-3.6-flash', effort: 'default' };
            },
          };
        },
      };
    },
  };

  const pages = Array.from({ length: 8 }, (_, index) => ({
    id: `p${index + 1}`,
    text: `However page ${index + 1} is not cheap. The toy itself costs parents NT$3,500 today.`,
  }));

  let requests = 0;
  let droppedOnce = false;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, options) => {
    requests++;
    const body = JSON.parse(options.body);
    const payload = JSON.parse(body.contents[0].parts[0].text);
    const shouldDropSecond = !droppedOnce && payload.questions.length > 1;
    if (shouldDropSecond) droppedOnce = true;
    const questions = payload.questions
      .filter((_question, idx) => !(shouldDropSecond && idx === 1))
      .map(question => ({
        id: question.id,
        incompleteTokens: [],
        cards: question.tokens.map(([index, word]) => makeMockCard(word, index)),
      }));
    return Response.json({
      candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify({ questions }) }] } }],
    });
  };

  try {
    const output = await generateVocabulary(env, 'teacher-1', { language: 'en', cefr: 'A2', chunk_size: 'small' }, pages);
    assert.equal(output.length, pages.length);
    assert.equal(droppedOnce, true, 'expected mock to simulate a dropped question in a multi-question batch');
    assert.ok(requests >= 5, `expected multiple batched requests plus retry, got ${requests}`);
    for (let index = 0; index < pages.length; index++) {
      const expectedTokens = wordTokens(pages[index].text, 'en');
      const cards = output[index].cards;
      assert.equal(cards.length, expectedTokens.length, `page ${index + 1} should cover every token`);
      assert.equal(cards.some(card => card.pendingDetails), false, `page ${index + 1} should have no pending cards`);
      for (const card of cards) {
        assert.equal(pages[index].text.slice(card.start, card.end), card.word);
      }
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('mergeVocabularyOutputs sorts sliced cards back in document order', () => {
  const question = { id: 'q1', text: 'First sentence. Second sentence.' };
  const merged = mergeVocabularyOutputs([question], [
    [{ questionId: 'q1', cards: [{ start: 16, end: 22, word: 'Second' }] }],
    [{ questionId: 'q1', cards: [{ start: 0, end: 5, word: 'First' }] }],
  ]);
  assert.deepEqual(merged[0].cards.map(card => card.word), ['First', 'Second']);
});

test('manual batchCount partitions questions into requested tiers and matches frontend word counts', () => {
  const pages = Array.from({ length: 10 }, (_, index) => ({
    id: `q${index + 1}`,
    text: `However page ${index + 1} is not cheap. The toy itself costs parents NT$3,500 today.`,
  }));
  const suggestion = suggestVocabularyTiers(pages.map(p => p.text), 'en');
  const backendWordCount = pages.reduce((sum, p) => sum + wordTokens(p.text, 'en').length, 0);
  assert.equal(suggestion.wordCount, backendWordCount);
  assert.equal(suggestion.suggestedTiers, Math.ceil(backendWordCount / 35));
  assert.equal(countQuestionWords('我下班後順路去買晚餐。', 'zh-TW'), wordTokens('我下班後順路去買晚餐。', 'zh-TW').length);

  const fiveTiers = planVocabularyBatches({ language: 'en' }, pages, 5);
  assert.equal(fiveTiers.length, 5);
  assert.deepEqual(fiveTiers.flat().map(slice => slice.questionId), pages.map(p => p.id));

  const singleLong = [{
    id: 'single',
    text: Array.from({ length: 6 }, (_, i) => `Sentence ${i + 1} has ten simple English words for Edward today.`).join(' '),
  }];
  const fourTiers = planVocabularyBatches({ language: 'en' }, singleLong, 4);
  assert.equal(fourTiers.length, 4);
  assert.equal(
    fourTiers.flat().reduce((sum, slice) => sum + slice.tokens.length, 0),
    wordTokens(singleLong[0].text, 'en').length,
  );

  assert.equal(parseBatchCount(undefined), null);
  assert.equal(parseBatchCount(12), 12);
  assert.throws(() => parseBatchCount(0), /1–60/);
  assert.throws(() => parseBatchCount(61), /1–60/);
  assert.throws(() => parseBatchCount(2.5), /1–60/);
});

test('generateVocabulary retries transient 503 and 429 errors and reports HTTP status on persistent failure', async () => {
  const encryptionKey = 'c'.repeat(64);
  const env = { GEMINI_ENCRYPTION_KEY: encryptionKey };
  const sealed = await sealKey(env, 'teacher-retry', 'AQ.TEST_retry_key_000000001');
  env.DB = {
    prepare() {
      return {
        bind() {
          return {
            async first() {
              return { key_ciphertext: sealed, model: 'gemini-3.5-flash-lite', effort: 'default' };
            },
          };
        },
      };
    },
  };

  const questions = [{ id: 'q1', text: 'Hello world.' }];
  const originalFetch = globalThis.fetch;
  let attempts = 0;
  globalThis.fetch = async (_url, options) => {
    attempts++;
    if (attempts === 1) return new Response('{}', { status: 503, headers: { 'retry-after': '0' } });
    if (attempts === 2) return new Response('{}', { status: 429, headers: { 'retry-after': '0' } });
    const body = JSON.parse(options.body);
    const payload = JSON.parse(body.contents[0].parts[0].text);
    return Response.json({
      candidates: [{
        finishReason: 'STOP',
        content: {
          parts: [{
            text: JSON.stringify({
              questions: payload.questions.map(q => ({
                id: q.id,
                incompleteTokens: [],
                cards: q.tokens.map(([index, word]) => makeMockCard(word, index)),
              })),
            }),
          }],
        },
      }],
    });
  };

  try {
    const recovered = await generateVocabulary(env, 'teacher-retry', { language: 'en', cefr: 'A2', chunk_size: 'small' }, questions);
    assert.equal(attempts, 3);
    assert.equal(recovered[0].cards.length, 2);

    attempts = 0;
    globalThis.fetch = async () => {
      attempts++;
      return new Response('{}', { status: 503, headers: { 'retry-after': '0' } });
    };
    await assert.rejects(
      () => generateVocabulary(env, 'teacher-retry', { language: 'en', cefr: 'A2', chunk_size: 'small' }, questions),
      /HTTP 503/,
    );
    assert.equal(attempts, 4);

    attempts = 0;
    globalThis.fetch = async () => {
      attempts++;
      return Response.json({ error: { message: 'bad param' } }, { status: 400 });
    };
    await assert.rejects(
      () => generateVocabulary(env, 'teacher-retry', { language: 'en', cefr: 'A2', chunk_size: 'small' }, questions),
      /Google 拒絕請求參數/,
    );
    assert.equal(attempts, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Phase 1: generateVocabulary reuses repeated words across batches via reuseId while preserving context and rejecting mismatches', async () => {
  const encryptionKey = 'd'.repeat(64);
  const env = { GEMINI_ENCRYPTION_KEY: encryptionKey };
  const sealed = await sealKey(env, 'teacher-reuse', 'AQ.TEST_reuse_key_00000001');
  env.DB = {
    prepare() {
      return {
        bind() {
          return {
            async first() {
              return { key_ciphertext: sealed, model: 'gemini-3.6-flash', effort: 'default' };
            },
          };
        },
      };
    },
  };

  const questions = [
    { id: 'q1', text: 'The smart toy helps Edward.' },
    { id: 'q2', text: 'Edward loves the toy that talks.' },
  ];

  const payloads = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    const payload = JSON.parse(body.contents[0].parts[0].text);
    payloads.push(payload);
    const knownByWord = new Map((payload.knownCards || []).map(([refId, word]) => [word.toLowerCase(), refId]));
    const responseQuestions = payload.questions.map(q => ({
      id: q.id,
      incompleteTokens: [],
      cards: q.tokens.map(([index, word]) => {
        const lower = word.toLowerCase();
        if (payloads.length === 2 && knownByWord.has(lower)) {
          return {
            startToken: index,
            endToken: index,
            reuseId: knownByWord.get(lower),
            exceptionReason: '',
            pronunciation: '',
            partOfSpeech: '',
            baseForm: '',
            wordFamily: [],
            verbForms: [],
            meaning: '',
            usage: '',
            usageZh: '',
            examples: [],
            similar: [],
          };
        }
        if (payloads.length === 2 && lower === 'talks' && knownByWord.has('the')) {
          return {
            ...makeMockCard(word, index),
            reuseId: knownByWord.get('the'),
          };
        }
        return { ...makeMockCard(word, index), reuseId: '' };
      }),
    }));
    return Response.json({
      candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify({ questions: responseQuestions }) }] } }],
    });
  };

  try {
    const output = await generateVocabulary(env, 'teacher-reuse', { language: 'en', cefr: 'A2', chunk_size: 'small' }, questions, 2);
    assert.equal(payloads.length, 2);
    assert.equal(payloads[0].knownCards, undefined);
    assert.ok(Array.isArray(payloads[1].knownCards));
    const knownWords = payloads[1].knownCards.map(([, word]) => word.toLowerCase()).sort();
    assert.deepEqual(knownWords, ['edward', 'the', 'toy']);

    const q2Cards = output[1].cards;
    const reusedThe = q2Cards.find(c => c.word === 'the');
    assert.equal(reusedThe.meaning, 'The 的中文意思');
    assert.equal(reusedThe.word, 'the');
    assert.equal(questions[1].text.slice(reusedThe.start, reusedThe.end), 'the');
    assert.equal(reusedThe.examples.length, 3);

    const freshThat = q2Cards.find(c => c.word === 'that');
    assert.equal(freshThat.meaning, 'that 的中文意思');

    const mismatchedTalks = q2Cards.find(c => c.word === 'talks');
    assert.equal(mismatchedTalks.meaning, 'talks 的中文意思', 'mismatched reuseId must not overwrite with "the"');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Phase 2: vocabulary_lexicon caches across assignments, respects CEFR/teacher isolation, and prioritizes teacher edits', async () => {
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    script: 'export default { fetch() { return new Response("ok"); } }',
    compatibilityDate: '2026-10-13',
    d1Databases: ['DB'],
  }));
  try {
    const db = await mf.getD1Database('DB');
    for (const file of (await readdir('migrations')).filter(x => x.endsWith('.sql')).sort()) {
      const sql = await readFile(`migrations/${file}`, 'utf8');
      for (const [, statement] of sql.matchAll(/\s*(CREATE TRIGGER[\s\S]+?\bEND\s*;|[^;]+;)/gi)) {
        await db.prepare(statement).run();
      }
    }
    const now = new Date().toISOString();
    await db.prepare('INSERT INTO teachers(id,email,display_name,password_hash,password_salt,created_at) VALUES(?,?,?,?,?,?)')
      .bind('t1', 't1@test.local', 'T1', 'h', 's', now).run();
    await db.prepare('INSERT INTO teachers(id,email,display_name,password_hash,password_salt,created_at) VALUES(?,?,?,?,?,?)')
      .bind('t2', 't2@test.local', 'T2', 'h', 's', now).run();

    const env = { DB: db };
    const hash = async value => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))),
      b => b.toString(16).padStart(2, '0')).join('');
    const assignmentA2 = { language: 'en', cefr: 'A2' };
    const generatedCard = {
      word: 'however', phrase: 'however', pronunciation: '[haʊˈɛvɚ]', partOfSpeech: '副詞',
      baseForm: 'however', meaning: '然而', usage: 'AI usage note', usageZh: 'AI 使用說明',
      wordFamily: [], verbForms: [],
      examples: ['A（甲）', 'B（乙）', 'C（丙）'], similar: ['yet'], language: 'en', cefr: 'A2',
    };
    const teacherCard = { ...generatedCard, usage: 'Teacher curated usage note' };

    await db.batch(await lexiconWrites(env, hash, 't1', assignmentA2, [generatedCard], 'generated'));
    await db.batch(await lexiconWrites(env, hash, 't1', assignmentA2, [teacherCard], 'teacher'));
    await db.batch(await lexiconWrites(env, hash, 't1', assignmentA2, [generatedCard], 'generated'));

    const loadedA2 = await loadLexiconCards(env, 't1', assignmentA2, [{ id: 'q1', text: 'However, it is great.' }]);
    assert.equal(loadedA2.length, 1);
    assert.equal(loadedA2[0].source, 'teacher');
    assert.equal(loadedA2[0].card.usage, 'Teacher curated usage note', 'generated write must not overwrite teacher edit');

    const loadedB1 = await loadLexiconCards(env, 't1', { language: 'en', cefr: 'B1' }, [{ id: 'q1', text: 'However, it is great.' }]);
    assert.equal(loadedB1.length, 0, 'lexicon must isolate by CEFR');

    const loadedOtherTeacher = await loadLexiconCards(env, 't2', assignmentA2, [{ id: 'q1', text: 'However, it is great.' }]);
    assert.equal(loadedOtherTeacher.length, 0, 'lexicon must isolate by teacher');
  } finally {
    await mf.dispose();
  }
});
