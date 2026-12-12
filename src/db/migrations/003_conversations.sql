-- 003: conversations, form answers, timing.

-- Every text an applicant sends in their private chat while they have an open
-- application, and every message the bot sends them. No other chat is stored.
CREATE TABLE messages (
  id             INTEGER PRIMARY KEY,
  application_id INTEGER NOT NULL REFERENCES applications (id),
  direction      TEXT NOT NULL CHECK (direction IN ('in','out')),
  text           TEXT NOT NULL,
  at             TEXT NOT NULL
);
CREATE INDEX messages_application ON messages (application_id, at);

-- Answers to the form fields, by field id (JSON), and where each came from (JSON).
ALTER TABLE applications ADD COLUMN answers TEXT;
ALTER TABLE applications ADD COLUMN answer_sources TEXT;
-- When the quiet period after the applicant's last message ends.
ALTER TABLE applications ADD COLUMN quiet_until TEXT;
-- How many reminders were sent.
ALTER TABLE applications ADD COLUMN reminder_count INTEGER NOT NULL DEFAULT 0;

-- Field edits by the user or the AI agent: old and new values. Shown only inside
-- the untrusted box (old values were typed by the applicant). Wiped with the rest.
CREATE TABLE field_edits (
  id             INTEGER PRIMARY KEY,
  application_id INTEGER NOT NULL REFERENCES applications (id),
  field_id       TEXT NOT NULL,
  field_label    TEXT NOT NULL,
  old_value      TEXT,
  new_value      TEXT,
  actor          TEXT NOT NULL CHECK (actor IN ('user','agent')),
  at             TEXT NOT NULL
);
CREATE INDEX field_edits_application ON field_edits (application_id);

-- Don't send before this time (the random delay before the intro).
ALTER TABLE outbox ADD COLUMN not_before TEXT;

-- Existing data: the stored reply becomes the first message of the conversation,
-- and messages already sent are added as the bot's side.
INSERT INTO messages (application_id, direction, text, at)
  SELECT id, 'in', raw_reply, COALESCE(replied_at, requested_at) FROM applications WHERE raw_reply IS NOT NULL;
INSERT INTO messages (application_id, direction, text, at)
  SELECT application_id, 'out', body, sent_at FROM outbox WHERE application_id IS NOT NULL AND sent_at IS NOT NULL;
UPDATE applications SET reminder_count = 1 WHERE reminder_sent_at IS NOT NULL;

-- The three answers the old fixed form collected, under the default field ids.
UPDATE applications SET answers = json_object(
    'name', name, 'andrew_id', andrew_id, 'grad_year', grad_year
  )
  WHERE name IS NOT NULL OR andrew_id IS NOT NULL OR grad_year IS NOT NULL;
UPDATE applications SET answers = json_remove(answers, '$.name') WHERE answers IS NOT NULL AND name IS NULL;
UPDATE applications SET answers = json_remove(answers, '$.andrew_id') WHERE answers IS NOT NULL AND andrew_id IS NULL;
UPDATE applications SET answers = json_remove(answers, '$.grad_year') WHERE answers IS NOT NULL AND grad_year IS NULL;

-- The reply now lives in messages.
UPDATE applications SET raw_reply = NULL;
