-- Approvals and rejections in WhatsApp ("group operations") are limited to 3 per
-- 10 minutes, 30 to 120 seconds apart. The ones that have to wait are kept here
-- until they run. New table only; nothing existing changes.
CREATE TABLE group_ops (
  id             INTEGER PRIMARY KEY,
  application_id INTEGER NOT NULL REFERENCES applications(id),
  group_jid      TEXT NOT NULL,
  requester_jid  TEXT NOT NULL,
  action         TEXT NOT NULL CHECK (action IN ('approve', 'reject')),
  -- The state to move to once WhatsApp confirms. NULL: the application was already
  -- decided (a blacklisted request, rejected on arrival); only WhatsApp is left.
  target_state   TEXT,
  actor          TEXT NOT NULL,
  event_action   TEXT NOT NULL,
  detail         TEXT,
  note           TEXT,
  -- A message to send the applicant afterwards (approved, rejected or expired).
  message        TEXT,
  created_at     TEXT NOT NULL,
  not_before     TEXT,
  attempts       INTEGER NOT NULL DEFAULT 0,
  last_error     TEXT,
  done_at        TEXT,
  -- done, failed, gone (the request no longer exists) or dropped (no longer possible)
  outcome        TEXT
);

CREATE INDEX group_ops_pending ON group_ops (done_at, not_before);
