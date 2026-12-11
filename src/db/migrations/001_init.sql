-- 001: first schema. Times are UTC ISO strings ("2026-12-11T05:30:00.000Z").

CREATE TABLE applications (
  id               INTEGER PRIMARY KEY,
  group_jid        TEXT NOT NULL,
  requester_jid    TEXT NOT NULL,          -- what WhatsApp gave us: a LID (...@lid) or a phone JID
  phone            TEXT,                   -- digits only, when known
  state            TEXT NOT NULL CHECK (state IN
                     ('WAITING_REPLY','NEEDS_REVIEW','FLAGGED','APPROVED','REJECTED','EXPIRED','CANCELLED')),
  requested_at     TEXT NOT NULL,
  intro_sent_at    TEXT,
  reminder_sent_at TEXT,
  replied_at       TEXT,
  decided_at       TEXT,
  decided_by       TEXT CHECK (decided_by IN ('bot','mo','claude','whatsapp')),
  name             TEXT,
  andrew_id        TEXT,
  grad_year        INTEGER,
  raw_reply        TEXT,
  reask_count      INTEGER NOT NULL DEFAULT 0,
  note             TEXT
);

CREATE INDEX applications_state ON applications (state);
CREATE INDEX applications_phone ON applications (phone);

-- At most one open application per person.
CREATE UNIQUE INDEX applications_one_open ON applications (requester_jid)
  WHERE state IN ('WAITING_REPLY','NEEDS_REVIEW','FLAGGED');

CREATE TABLE blacklist (
  id         INTEGER PRIMARY KEY,
  kind       TEXT NOT NULL CHECK (kind IN ('phone','andrew_id')),
  value      TEXT NOT NULL,
  reason     TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (kind, value)
);

CREATE TABLE events (
  id             INTEGER PRIMARY KEY,
  application_id INTEGER REFERENCES applications (id),   -- NULL for blacklist changes
  at             TEXT NOT NULL,
  actor          TEXT NOT NULL CHECK (actor IN ('bot','mo','claude','whatsapp')),
  action         TEXT NOT NULL,
  detail         TEXT
);

CREATE INDEX events_application ON events (application_id);

CREATE TABLE outbox (
  id             INTEGER PRIMARY KEY,
  kind           TEXT NOT NULL CHECK (kind IN ('intro','reminder','reask','received','summary')),
  to_jid         TEXT NOT NULL,
  body           TEXT NOT NULL,
  application_id INTEGER REFERENCES applications (id),
  created_at     TEXT NOT NULL,
  sent_at        TEXT,
  attempts       INTEGER NOT NULL DEFAULT 0,
  last_error     TEXT
);

CREATE INDEX outbox_unsent ON outbox (sent_at, id);
