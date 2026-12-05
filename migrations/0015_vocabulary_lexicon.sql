CREATE TABLE IF NOT EXISTS vocabulary_lexicon (
  id TEXT PRIMARY KEY,
  teacher_id TEXT NOT NULL REFERENCES teachers(id) ON DELETE CASCADE,
  language TEXT NOT NULL,
  cefr TEXT NOT NULL,
  word_key TEXT NOT NULL,
  part_of_speech TEXT NOT NULL,
  meaning TEXT NOT NULL,
  content TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'generated',
  updated_at TEXT NOT NULL,
  UNIQUE(teacher_id, language, cefr, word_key, part_of_speech, meaning)
);

CREATE INDEX IF NOT EXISTS vocabulary_lexicon_lookup
  ON vocabulary_lexicon(teacher_id, language, cefr, word_key, source, updated_at DESC);
