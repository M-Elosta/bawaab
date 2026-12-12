-- 004: several groups.

-- Every group the bot screens (or used to). Only enabled groups are screened.
CREATE TABLE groups (
  jid        TEXT PRIMARY KEY,
  enabled    INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  name       TEXT NOT NULL,          -- the name used in messages
  form_json  TEXT,                   -- form fields (JSON), NULL = the default form
  texts_json TEXT,                   -- message texts (JSON), NULL = the default texts
  updated_at TEXT NOT NULL
);

-- The group chosen in the dashboard before (M9) becomes the first enabled group,
-- with the form fields that were set (M11).
INSERT INTO groups (jid, enabled, name, form_json, texts_json, updated_at)
  SELECT g.value, 1, COALESCE(n.value, 'our group'), f.value, NULL, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM meta g
  LEFT JOIN meta n ON n.key = 'group_name'
  LEFT JOIN meta f ON f.key = 'form_fields'
  WHERE g.key = 'group_jid';

-- One open application per person per group (one person can ask to join several groups).
DROP INDEX applications_one_open;
CREATE UNIQUE INDEX applications_one_open ON applications (requester_jid, group_jid)
  WHERE state IN ('WAITING_REPLY','NEEDS_REVIEW','NEEDS_HUMAN');
CREATE INDEX applications_group ON applications (group_jid);

-- A blacklist entry applies to every group (NULL) or to one group.
ALTER TABLE blacklist ADD COLUMN group_jid TEXT;
