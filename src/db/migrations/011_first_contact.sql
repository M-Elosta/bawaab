-- Human first contact. Additive only.
-- When the short opener was sent (the first message to someone who asked to join
-- but hasn't written yet). The reply deadline counts from it.
ALTER TABLE applications ADD COLUMN opener_sent_at TEXT;

-- People who wrote to the bot without a join request. Only who and when, never
-- what they wrote. A join request from them within 7 days counts as warm.
CREATE TABLE contacts (
  id         INTEGER PRIMARY KEY,
  jid        TEXT NOT NULL UNIQUE,
  alt_jid    TEXT,
  phone      TEXT,
  first_at   TEXT NOT NULL,
  last_at    TEXT NOT NULL,
  -- When they got the one reply ("please send your join request first").
  nudged_at  TEXT
);
CREATE INDEX contacts_phone ON contacts (phone);

-- The new kinds of message (opener, form, nudge). The outbox's kind column has a
-- fixed list of allowed values that SQLite can only change by rebuilding the
-- table, so the new kind goes here instead (kind holds the nearest old one).
ALTER TABLE outbox ADD COLUMN purpose TEXT;
