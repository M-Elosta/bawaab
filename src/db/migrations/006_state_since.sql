-- When each application entered its current state ("waiting since" on the list).
-- Also: forms get a Name field type, and texts still on the old defaults move to
-- the new ones. Those two are JSON changes, done in code (see connection.ts).
ALTER TABLE applications ADD COLUMN state_since TEXT;

UPDATE applications SET state_since = CASE
  WHEN state IN ('APPROVED', 'REJECTED', 'EXPIRED', 'CANCELLED') AND decided_at IS NOT NULL THEN decided_at
  WHEN state = 'WAITING_REPLY' THEN requested_at
  ELSE COALESCE(
    (SELECT MAX(e.at) FROM events e
      WHERE e.application_id = applications.id
        AND e.action IN ('replied', 'needs_human', 'flagged', 'reply_completed')),
    requested_at)
END;
