-- 002: accounts and roles.
-- People are now "user" (owner/admins) or "agent" (a browser AI agent), not named.
-- FLAGGED becomes NEEDS_HUMAN, with the reason kept in human_reason.
-- The outbox accepts the message kinds later milestones need.

CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,            -- sha256 of the cookie token; the token itself is never stored
  role       TEXT NOT NULL CHECK (role IN ('user','agent')),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX sessions_expires ON sessions (expires_at);

-- applications: new state name, new actor names, human_reason.
CREATE TABLE applications_new (
  id               INTEGER PRIMARY KEY,
  group_jid        TEXT NOT NULL,
  requester_jid    TEXT NOT NULL,
  phone            TEXT,
  state            TEXT NOT NULL CHECK (state IN
                     ('WAITING_REPLY','NEEDS_REVIEW','NEEDS_HUMAN','APPROVED','REJECTED','EXPIRED','CANCELLED')),
  requested_at     TEXT NOT NULL,
  intro_sent_at    TEXT,
  reminder_sent_at TEXT,
  replied_at       TEXT,
  decided_at       TEXT,
  decided_by       TEXT CHECK (decided_by IN ('bot','user','agent','whatsapp')),
  name             TEXT,
  andrew_id        TEXT,
  grad_year        INTEGER,
  raw_reply        TEXT,
  reask_count      INTEGER NOT NULL DEFAULT 0,
  note             TEXT,
  human_reason     TEXT
);
INSERT INTO applications_new
  SELECT id, group_jid, requester_jid, phone,
         CASE state WHEN 'FLAGGED' THEN 'NEEDS_HUMAN' ELSE state END,
         requested_at, intro_sent_at, reminder_sent_at, replied_at, decided_at,
         CASE decided_by WHEN 'mo' THEN 'user' WHEN 'claude' THEN 'agent' ELSE decided_by END,
         name, andrew_id, grad_year, raw_reply, reask_count, note,
         CASE state WHEN 'FLAGGED' THEN note END
  FROM applications;
DROP TABLE applications;
ALTER TABLE applications_new RENAME TO applications;
CREATE INDEX applications_state ON applications (state);
CREATE INDEX applications_phone ON applications (phone);
CREATE UNIQUE INDEX applications_one_open ON applications (requester_jid)
  WHERE state IN ('WAITING_REPLY','NEEDS_REVIEW','NEEDS_HUMAN');

-- events: new actor names.
CREATE TABLE events_new (
  id             INTEGER PRIMARY KEY,
  application_id INTEGER REFERENCES applications (id),
  at             TEXT NOT NULL,
  actor          TEXT NOT NULL CHECK (actor IN ('bot','user','agent','whatsapp')),
  action         TEXT NOT NULL,
  detail         TEXT
);
INSERT INTO events_new
  SELECT id, application_id, at,
         CASE actor WHEN 'mo' THEN 'user' WHEN 'claude' THEN 'agent' ELSE actor END,
         CASE action WHEN 'flagged' THEN 'needs_human' ELSE action END,
         detail
  FROM events;
DROP TABLE events;
ALTER TABLE events_new RENAME TO events;
CREATE INDEX events_application ON events (application_id);

-- outbox: more message kinds.
CREATE TABLE outbox_new (
  id             INTEGER PRIMARY KEY,
  kind           TEXT NOT NULL CHECK (kind IN
                   ('intro','reminder','reask','received','summary','message','approved','rejected','expired','also_received','alert')),
  to_jid         TEXT NOT NULL,
  body           TEXT NOT NULL,
  application_id INTEGER REFERENCES applications (id),
  created_at     TEXT NOT NULL,
  sent_at        TEXT,
  attempts       INTEGER NOT NULL DEFAULT 0,
  last_error     TEXT
);
INSERT INTO outbox_new SELECT id, kind, to_jid, body, application_id, created_at, sent_at, attempts, last_error FROM outbox;
DROP TABLE outbox;
ALTER TABLE outbox_new RENAME TO outbox;
CREATE INDEX outbox_unsent ON outbox (sent_at, id);
