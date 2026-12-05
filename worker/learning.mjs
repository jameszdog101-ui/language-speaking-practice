import { audioResponse } from './audio.mjs';
import {
  cardTemplate,
  geminiSettings,
  generateVocabularyBatch,
  hasChineseTranslation,
  isReusableCard,
  mergeKnownCards,
  mergeVocabularyOutputs,
  normalizeWordKey,
  parseBatchCount,
  planVocabularyBatches,
  readWordFamily,
  validVerbForms,
  wordTokens,
} from './gemini.mjs';

const audioTypes = new Set(['audio/wav', 'audio/mpeg', 'audio/mp4', 'audio/ogg', 'audio/webm', 'audio/aac']);
const maxAudioBytes = 15 * 1024 * 1024;

async function context(req, env, input, h) {
  if (input.sessionId) {
    const session = await h.authorizeSession(req, env, input.sessionId);
    const student = session ? null : await h.student(req, env);
    if (!session && !student) return null;
    return env.DB.prepare(`SELECT ans.question_text text,s.assignment_language language,s.assignment_cefr cefr,s.assignment_vocabulary_version vocabulary_version,ans.sentence_id id
      FROM answers ans JOIN sessions s ON s.id=ans.session_id JOIN assignments a ON a.id=s.assignment_id
      WHERE ans.sentence_id=? AND s.id=? AND (? OR s.student_account_id=?) AND s.deleted_at IS NULL AND a.deleted_at IS NULL`)
      .bind(input.questionId, input.sessionId, Number(Boolean(session)), student?.id || '').first();
  }
  if (input.code) {
    return env.DB.prepare(`SELECT q.id,q.text,a.language,a.cefr,a.vocabulary_version FROM sentences q JOIN assignments a ON a.id=q.assignment_id
      WHERE q.id=? AND a.code=? AND a.deleted_at IS NULL AND a.publication_state='published'`).bind(input.questionId, String(input.code).toUpperCase()).first();
  }
  const teacher = await h.teacher(req, env);
  if (!teacher) return null;
  const row = await env.DB.prepare(`SELECT q.id,q.text,a.language,a.cefr,a.vocabulary_version,a.teacher_id FROM sentences q JOIN assignments a ON a.id=q.assignment_id
    WHERE q.id=? AND a.deleted_at IS NULL`).bind(input.questionId).first();
  return row && h.canEdit(teacher, row) ? row : null;
}

function audioHash(hash, question) { return hash(JSON.stringify([question.language, question.text])); }
export function cardsHash(hash, question) {
  const context = [question.language, question.text, question.cefr];
  if ((question.vocabulary_version ?? 1) > 1) context.unshift(question.vocabulary_version);
  return hash(JSON.stringify(context));
}

export async function cardWrites(env, hash, assignment, output) {
  const statements = [];
  let count = 0;
  for (const q of output) {
    const version = await cardsHash(hash, { ...assignment, text: q.text });
    const records = await Promise.all(q.cards.map(async card => ({
      id: await hash(JSON.stringify([q.id, version, card.start, card.end])),
      start: card.start, end: card.end, content: JSON.stringify(card),
    })));
    for (let offset = 0; offset < records.length; offset += 50) {
      statements.push(env.DB.prepare(`INSERT OR IGNORE INTO vocabulary_cards(id,sentence_id,context_hash,start_offset,end_offset,content)
        SELECT json_extract(value,'$.id'),?,?,json_extract(value,'$.start'),json_extract(value,'$.end'),json_extract(value,'$.content') FROM json_each(?)`)
        .bind(q.id, version, JSON.stringify(records.slice(offset, offset + 50))));
    }
    count += q.cards.length;
  }
  return { statements, count };
}

export async function claimVocabulary(env, assignment, duration = 180000, publish = false) {
  const token = crypto.randomUUID(), now = new Date().toISOString();
  const result = await env.DB.prepare(`UPDATE assignments SET vocabulary_job_token=?,vocabulary_job_until=?,vocabulary_job_error=NULL
    ${publish ? ",publication_state='published',revision=revision+1" : ''}
    WHERE id=? AND revision=? AND deleted_at IS NULL AND (vocabulary_job_until IS NULL OR vocabulary_job_until<=?)`)
    .bind(token, new Date(Date.now() + duration).toISOString(), assignment.id, assignment.revision, now).run();
  return result.meta.changes ? token : null;
}

export async function finishVocabulary(env, assignmentId, token, problem = null) {
  await env.DB.prepare(`UPDATE assignments SET vocabulary_job_token=NULL,vocabulary_job_until=NULL,vocabulary_job_error=?
    WHERE id=? AND vocabulary_job_token=?`).bind(problem, assignmentId, token).run();
}

export function vocabularyStatus(assignment) {
  const generating = Boolean(assignment.vocabulary_job_until && assignment.vocabulary_job_until > new Date().toISOString());
  const problem = assignment.vocabulary_job_error;
  return {
    generating,
    error: (problem?.startsWith('每項詞族須有不同的詞形') ? 'Gemini 回傳的詞族資料不完整。可重新生成。' : problem) || (!generating && assignment.vocabulary_job_token
      ? '語塊卡生成工作已逾時，可以重新啟動。' : null),
    published: assignment.publication_state === 'published',
    ready: assignment.vocabulary_version >= 2,
    revision: assignment.revision,
  };
}

export async function assertVocabularyLease(env, { assignmentId, teacherId, revision, lease }) {
  const assignment = await env.DB.prepare(`SELECT id,language,cefr,chunk_size,vocabulary_version FROM assignments
    WHERE id=? AND teacher_id=? AND revision=? AND vocabulary_job_token=? AND vocabulary_job_until>? AND deleted_at IS NULL`)
    .bind(assignmentId, teacherId, revision, lease, new Date().toISOString()).first();
  if (!assignment) throw Error('生成期間作業已有更新或已移除');
  return assignment;
}

export async function loadLexiconCards(env, teacherId, assignment, questions, maxEntries = 140) {
  const keys = [...new Set(questions.flatMap(q =>
    wordTokens(q.text, assignment.language).map(token => normalizeWordKey(token.text, assignment.language))
  ).filter(Boolean))];
  if (!keys.length) return [];
  try {
    const { results } = await env.DB.prepare(`SELECT word_key,content,source FROM vocabulary_lexicon
      WHERE teacher_id=? AND language=? AND cefr=? AND word_key IN (SELECT value FROM json_each(?))
      ORDER BY CASE WHEN source='teacher' THEN 0 ELSE 1 END, updated_at DESC LIMIT ?`)
      .bind(teacherId, assignment.language, assignment.cefr, JSON.stringify(keys.slice(0, 500)), maxEntries).all();
    const list = [];
    const seen = new Set();
    for (const row of results) {
      let parsed;
      try { parsed = JSON.parse(row.content); } catch { continue; }
      if (!isReusableCard(parsed)) continue;
      const sig = `${row.word_key}|${parsed.partOfSpeech}|${parsed.meaning}`;
      if (seen.has(sig)) continue;
      seen.add(sig);
      list.push({ refId: `r${list.length + 1}`, wordKey: row.word_key, source: row.source, card: cardTemplate(parsed) });
    }
    return list;
  } catch {
    return [];
  }
}

export async function lexiconWrites(env, hash, teacherId, assignment, cards, source = 'generated') {
  const unique = new Map();
  for (const card of Array.isArray(cards) ? cards : []) {
    if (!isReusableCard(card)) continue;
    const wordKey = normalizeWordKey(card.word, assignment.language);
    if (!wordKey) continue;
    const sig = `${wordKey}|${card.partOfSpeech}|${card.meaning}`;
    if (!unique.has(sig)) unique.set(sig, { wordKey, card: cardTemplate(card) });
  }
  if (!unique.size) return [];
  const now = new Date().toISOString();
  const records = await Promise.all([...unique.values()].map(async ({ wordKey, card }) => ({
    id: await hash(JSON.stringify([teacherId, assignment.language, assignment.cefr, wordKey, card.partOfSpeech, card.meaning])),
    wordKey,
    partOfSpeech: card.partOfSpeech,
    meaning: card.meaning,
    content: JSON.stringify(card),
  })));
  const statements = [];
  for (let offset = 0; offset < records.length; offset += 40) {
    statements.push(env.DB.prepare(`INSERT INTO vocabulary_lexicon(id,teacher_id,language,cefr,word_key,part_of_speech,meaning,content,source,updated_at)
      SELECT json_extract(value,'$.id'),?,?,?,json_extract(value,'$.wordKey'),json_extract(value,'$.partOfSpeech'),
        json_extract(value,'$.meaning'),json_extract(value,'$.content'),?,? FROM json_each(?) WHERE 1
      ON CONFLICT(teacher_id,language,cefr,word_key,part_of_speech,meaning) DO UPDATE SET
        content=CASE WHEN vocabulary_lexicon.source='teacher' AND excluded.source!='teacher' THEN vocabulary_lexicon.content ELSE excluded.content END,
        source=CASE WHEN vocabulary_lexicon.source='teacher' THEN 'teacher' ELSE excluded.source END,
        updated_at=excluded.updated_at`)
      .bind(teacherId, assignment.language, assignment.cefr, source, now, JSON.stringify(records.slice(offset, offset + 40))));
  }
  return statements;
}

export async function loadVocabularyJob(env, job) {
  const assignment = await assertVocabularyLease(env, job);
  const { results: questions } = await env.DB.prepare('SELECT id,text FROM sentences WHERE assignment_id=? ORDER BY position')
    .bind(job.assignmentId).all();
  const initialKnownCards = await loadLexiconCards(env, job.teacherId, assignment, questions);
  return { assignment, questions, batches: planVocabularyBatches(assignment, questions, job.batchCount ?? null), initialKnownCards };
}

export async function saveVocabularyJob(env, job, assignment, questions, batchOutputs, hash) {
  await assertVocabularyLease(env, job);
  const version = assignment.vocabulary_version + 1;
  const output = mergeVocabularyOutputs(questions, batchOutputs);
  let pending = 0;
  for (const question of output) {
    if (!question.cards.some(card => card.pendingDetails)) continue;
    const previousHash = await cardsHash(hash, { ...assignment, text: question.text });
    const rows = await env.DB.prepare('SELECT content FROM vocabulary_cards WHERE sentence_id=? AND context_hash=?')
      .bind(question.id, previousHash).all();
    const previous = new Map(rows.results.map(row => {
      const card = JSON.parse(row.content);
      return [`${card.start}:${card.end}`, card];
    }));
    question.cards = question.cards.map(card => {
      if (!card.pendingDetails) return card;
      const saved = previous.get(`${card.start}:${card.end}`);
      if (saved?.meaning && !saved.pendingDetails) return saved;
      pending++;
      return card;
    });
  }
  const cards = await cardWrites(env, hash, { ...assignment, vocabulary_version: version }, output);
  const lexicon = await lexiconWrites(env, hash, job.teacherId, assignment, output.flatMap(q => q.cards), 'generated');
  const firstCards = assignment.vocabulary_version === 1 ? [env.DB.prepare(`UPDATE sessions AS s
    SET assignment_vocabulary_version=? WHERE assignment_id=? AND assignment_vocabulary_version=1
      AND assignment_language=? AND assignment_cefr=? AND NOT EXISTS (
        SELECT 1 FROM answers ans LEFT JOIN sentences q ON q.id=ans.sentence_id
        WHERE ans.session_id=s.id AND (q.id IS NULL OR q.text IS NOT ans.question_text)
      )`).bind(version, job.assignmentId, assignment.language, assignment.cefr)] : [];
  await env.DB.batch([
    env.DB.prepare(`UPDATE assignments SET publication_state='published',vocabulary_version=?,
      revision=CASE WHEN vocabulary_job_token=? THEN ? ELSE revision END,
      vocabulary_job_token=NULL,vocabulary_job_until=NULL,vocabulary_job_error=? WHERE id=?`)
      .bind(version, job.lease, job.revision + 1, pending ? `語塊卡已更新，${pending} 個詞的詳細說明待補。` : null, job.assignmentId),
    ...cards.statements,
    ...lexicon,
    ...firstCards,
  ]);
  return { published: true, count: cards.count };
}

export async function generateAssignmentVocabulary(env, job, hash) {
  const { assignment, questions, batches, initialKnownCards } = await loadVocabularyJob(env, job);
  let knownCards = initialKnownCards;
  const batchOutputs = [];
  for (const batch of batches) {
    const batchOutput = await generateVocabularyBatch(env, job.teacherId, assignment, batch, knownCards);
    batchOutputs.push(batchOutput);
    knownCards = mergeKnownCards(knownCards, batchOutput.flatMap(entry => entry.cards), assignment.language);
  }
  return saveVocabularyJob(env, job, assignment, questions, batchOutputs, hash);
}

export async function learningRoutes(req, env, url, h) {
  const { teacher, student, canEdit, fail, response, bodyJson, hash } = h;
  const path = url.pathname;
  if (path === '/api/teacher/gemini' || path === '/api/teacher/gemini/check') {
    const account = await teacher(req, env);
    return account ? geminiSettings(req, env, account, h, path.endsWith('/check')) : fail('請先登入', 401);
  }
  const generate = /^\/api\/teacher\/assignments\/([^/]+)\/(publish|vocabulary)$/.exec(path);
  if (generate && (req.method === 'POST' || (req.method === 'GET' && generate[2] === 'vocabulary'))) {
    const account = await teacher(req, env);
    if (!account) return fail('請先登入', 401);
    const assignment = await env.DB.prepare('SELECT * FROM assignments WHERE id=? AND deleted_at IS NULL').bind(generate[1]).first();
    if (!assignment || account.id !== assignment.teacher_id) return fail('只有發布教師可以使用自己的 Gemini Key 生成', 404);
    if (req.method === 'GET') return response(vocabularyStatus(assignment));
    const publishing = generate[2] === 'publish';
    if (publishing && assignment.publication_state === 'published')
      return response({ published: true, generating: vocabularyStatus(assignment).generating });
    if (!publishing && assignment.publication_state === 'draft') return fail('請先發布作業', 409);
    let batchCount = null;
    try {
      const raw = await req.text();
      if (raw.trim()) {
        const body = JSON.parse(raw);
        batchCount = parseBatchCount(body?.batchCount);
      }
    } catch (error) {
      return fail(error instanceof SyntaxError ? 'JSON 格式錯誤' : error.message, 400);
    }
    const enqueue = async () => {
      const lease = await claimVocabulary(env, assignment, 15 * 60 * 1000, publishing);
      if (!lease) {
        const current = await env.DB.prepare('SELECT * FROM assignments WHERE id=? AND deleted_at IS NULL').bind(assignment.id).first();
        if (current && (vocabularyStatus(current).generating || (publishing && current.publication_state === 'published')))
          return response({ published: current.publication_state === 'published', generating: vocabularyStatus(current).generating }, 202);
        return fail('作業已有變更，請重新整理後再試。', 409);
      }
      try {
        await env.VOCABULARY_WORKFLOW.create({
          id: lease,
          params: {
            assignmentId: assignment.id,
            teacherId: account.id,
            revision: assignment.revision + Number(publishing),
            lease,
            ...(batchCount ? { batchCount } : {}),
          },
        });
        return response({ published: true, generating: true }, 202);
      } catch {
        const problem = '暫時無法排入語塊卡生成工作，請稍後重試。';
        await finishVocabulary(env, assignment.id, lease, problem);
        if (publishing) return response({ published: true, generating: false, error: problem });
        return fail(problem, 503);
      }
    };
    const queued = enqueue();
    h.waitUntil(queued);
    return queued;
  }

  const edit = /^\/api\/teacher\/question-vocabulary\/([^/]+)$/.exec(path);
  if (edit && req.method === 'PUT') {
    const account = await teacher(req, env);
    if (!account) return fail('請先登入', 401);
    const assignment = await env.DB.prepare(`SELECT a.* FROM assignments a JOIN sentences q ON q.assignment_id=a.id
      WHERE q.id=? AND a.teacher_id=? AND a.deleted_at IS NULL AND a.publication_state='published' AND a.vocabulary_version>=2`)
      .bind(edit[1], account.id).first();
    if (!assignment) return fail('找不到可編輯的語塊卡', 404);
    const input = await bodyJson(req);
    if (input.revision !== assignment.revision) return fail('作業已更新，請重新載入後修改', 409);
    const text = (value, max) => typeof value === 'string' && value.trim() && value.trim().length <= max ? value.trim() : '';
    const pronunciation = text(input.pronunciation, 180), meaning = text(input.meaning, 350), usage = text(input.usage, 350);
    const partOfSpeech = text(input.partOfSpeech, 80), usageZh = text(input.usageZh, 350);
    const baseForm = text(input.baseForm, 180);
    const verbForms = Array.isArray(input.verbForms) ? input.verbForms.map(value => text(value, 180)) : [];
    const examples = Array.isArray(input.examples) ? [...new Set(input.examples.map(value => text(value, 350)).filter(Boolean))] : [];
    const similar = Array.isArray(input.similar) ? [...new Set(input.similar.map(value => text(value, 350)).filter(Boolean))] : [];
    const required = assignment.language === 'en' ? 3 : 2;
    if (!pronunciation || !meaning || !usage || (examples.length !== required && !(partOfSpeech === '專有名詞' && !examples.length)) || similar.length > 3)
      return fail(`請填寫發音、翻譯、使用情境及 ${required} 個不同的例句。相似詞最多 3 個。`);
    const { results: questions } = await env.DB.prepare('SELECT id,text FROM sentences WHERE assignment_id=? ORDER BY position').bind(assignment.id).all();
    const output = [];
    let found = false, problem, editedCard = null;
    for (const q of questions) {
      const context = await cardsHash(hash, { ...assignment, text: q.text });
      const rows = await env.DB.prepare('SELECT id,content FROM vocabulary_cards WHERE sentence_id=? AND context_hash=? ORDER BY start_offset')
        .bind(q.id, context).all();
      const cards = rows.results.map(row => {
        const card = JSON.parse(row.content);
        if (q.id !== edit[1] || row.id !== input.cardId) return card;
        found = true;
        let wordFamily = [];
        try { wordFamily = readWordFamily(input.wordFamily ?? card.wordFamily ?? [], card.wordFamily); }
        catch (error) { problem = error.message; }
        if (card.partOfSpeech && !partOfSpeech) problem = '請填寫詞性。';
        if (assignment.language === 'en' && (card.usageZh || usageZh || card.reviewFields) &&
          (!/\p{Script=Han}/u.test(usageZh) || !examples.every(hasChineseTranslation)))
          problem = '請填寫中文使用情境，並在每個英文例句後加上括號中文翻譯。';
        if (assignment.language === 'en' && (card.baseForm || baseForm || wordFamily.length || verbForms.length || card.reviewFields) &&
          (!baseForm || !validVerbForms(partOfSpeech, baseForm, verbForms)))
          problem = '請填寫原形。動詞的三態須依序為原形、過去式、過去分詞，且第一項須與原形相同。';
        editedCard = { ...card, pronunciation, meaning, usage, partOfSpeech, baseForm, wordFamily, verbForms, usageZh, examples, similar, pendingDetails: undefined, reviewFields: undefined };
        return editedCard;
      });
      output.push({ ...q, cards });
    }
    if (!found) return fail('找不到可編輯的語塊卡', 404);
    if (problem) return fail(problem);
    const cards = await cardWrites(env, hash, { ...assignment, vocabulary_version: assignment.vocabulary_version + 1 }, output);
    const lexicon = editedCard ? await lexiconWrites(env, hash, account.id, assignment, [editedCard], 'teacher') : [];
    try {
      await env.DB.batch([
        env.DB.prepare(`UPDATE assignments SET vocabulary_version=?,revision=CASE
          WHEN vocabulary_job_until IS NULL OR vocabulary_job_until<=? THEN ? ELSE revision END WHERE id=?`)
          .bind(assignment.vocabulary_version + 1, new Date().toISOString(), assignment.revision + 1, assignment.id),
        ...cards.statements,
        ...lexicon,
      ]);
    } catch (error) {
      if (/assignment_revision_conflict/.test(String(error))) return fail('作業正在更新，請重新載入後修改', 409);
      throw error;
    }
    return response({ revision: assignment.revision + 1 });
  }

  const upload = /^\/api\/teacher\/question-audio\/([^/]+)$/.exec(path);
  if (upload && req.method === 'PUT') {
    const account = await teacher(req, env);
    if (!account) return fail('請先登入', 401);
    const row = await env.DB.prepare(`SELECT q.id,q.text,a.id assignment_id,a.teacher_id,a.language,a.revision FROM sentences q
      JOIN assignments a ON a.id=q.assignment_id WHERE q.id=? AND a.deleted_at IS NULL`).bind(upload[1]).first();
    if (!row || !canEdit(account, row)) return fail('找不到題目', 404);
    const revision = url.searchParams.get('revision');
    if (revision && Number(revision) !== row.revision) return fail('題目已變更，請重新載入後上傳', 409);
    const mime = (req.headers.get('content-type') || '').split(';')[0];
    if (!audioTypes.has(mime)) return fail('請選擇支援的 MP3、WAV、M4A、AAC、OGG 或 WebM 音檔', 415);
    if (Number(req.headers.get('content-length')) > maxAudioBytes) return fail('音檔最多 15 MB', 413);
    const bytes = await req.arrayBuffer();
    if (!bytes.byteLength || bytes.byteLength > maxAudioBytes) return fail('音檔大小須介於 1 Byte 與 15 MB', 413);
    const version = await audioHash(hash, row);
    const previous = await env.DB.prepare('SELECT r2_key FROM question_audio WHERE sentence_id=? AND context_hash=?').bind(row.id, version).first();
    const key = `question-audio/${row.assignment_id}/${row.id}/${crypto.randomUUID()}`;
    await env.AUDIO.put(key, bytes, { httpMetadata: { contentType: mime } });
    try {
      const result = await env.DB.prepare(`INSERT INTO question_audio(sentence_id,context_hash,r2_key,mime_type,byte_size)
        SELECT ?,?,?,?,? WHERE EXISTS (SELECT 1 FROM assignments WHERE id=? AND revision=? AND deleted_at IS NULL)
        ON CONFLICT(sentence_id,context_hash) DO UPDATE SET r2_key=excluded.r2_key,mime_type=excluded.mime_type,byte_size=excluded.byte_size
        WHERE question_audio.r2_key=?`
      ).bind(row.id, version, key, mime, bytes.byteLength, row.assignment_id, row.revision, previous?.r2_key || null).run();
      if (!result.meta.changes) {
        await env.AUDIO.delete(key);
        return fail('題目或音檔已變更，請重新載入後上傳', 409);
      }
    } catch (error) { await env.AUDIO.delete(key); throw error; }
    if (previous) await env.AUDIO.delete(previous.r2_key).catch(() => {});
    return response({ ok: true });
  }

  const audioGet = path === '/api/learning/audio' && req.method === 'GET';
  if ((path === '/api/learning/context' && req.method === 'POST') || audioGet) {
    const input = audioGet ? Object.fromEntries(url.searchParams) : await bodyJson(req);
    if (typeof input.questionId !== 'string') return fail('找不到題目', 404);
    const question = await context(req, env, input, h);
    if (!question) return fail('找不到題目', 404);
    const audio = await env.DB.prepare('SELECT * FROM question_audio WHERE sentence_id=? AND context_hash=?').bind(question.id, await audioHash(hash, question)).first();
    if (audioGet) return audio ? audioResponse(req, env.AUDIO, audio) : fail('尚未提供題目朗讀音檔', 404);
    const cards = await env.DB.prepare('SELECT id,content FROM vocabulary_cards WHERE sentence_id=? AND context_hash=? ORDER BY start_offset')
      .bind(question.id, await cardsHash(hash, question)).all();
    const query = new URLSearchParams({ questionId: question.id });
    if (input.sessionId) query.set('sessionId', input.sessionId);
    else if (input.code) query.set('code', input.code);
    return response({ cards: cards.results.map(row => ({ id: row.id, ...JSON.parse(row.content) })),
      audioUrl: audio ? `/api/learning/audio?${query}` : null });
  }

  if (path !== '/api/student/vocabulary') return null;
  const account = await student(req, env);
  if (!account) return fail('請先登入學生帳號', 401);
  if (req.method === 'GET') {
    const cards = await env.DB.prepare('SELECT card_id,saved_at,content FROM student_vocabulary WHERE student_id=? ORDER BY saved_at DESC').bind(account.id).all();
    return response({ cards: cards.results.map(row => ({ id: row.card_id, savedAt: row.saved_at, ...JSON.parse(row.content) })) });
  }
  if (req.method === 'DELETE') {
    const cardId = url.searchParams.get('card');
    await env.DB.prepare('DELETE FROM student_vocabulary WHERE student_id=? AND card_id=?').bind(account.id, cardId || '').run();
    return response({ ok: true });
  }
  if (req.method === 'POST') {
    const body = await bodyJson(req);
    if (typeof body.questionId !== 'string' || typeof body.cardId !== 'string') return fail('找不到單字卡', 404);
    const question = await context(req, env, body, h);
    if (!question) return fail('找不到題目', 404);
    const card = await env.DB.prepare('SELECT id,content FROM vocabulary_cards WHERE id=? AND sentence_id=? AND context_hash=?')
      .bind(body.cardId, question.id, await cardsHash(hash, question)).first();
    if (!card) return fail('找不到單字卡，請重新載入', 404);
    await env.DB.prepare(`INSERT INTO student_vocabulary(student_id,card_id,content,saved_at) VALUES(?,?,?,?)
      ON CONFLICT(student_id,card_id) DO UPDATE SET content=excluded.content,saved_at=excluded.saved_at`)
      .bind(account.id, card.id, card.content, new Date().toISOString()).run();
    return response({ ok: true });
  }
  return fail('路徑不存在', 404);
}
