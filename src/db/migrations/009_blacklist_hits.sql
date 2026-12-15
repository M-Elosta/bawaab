-- How many times each blacklist entry rejected someone, and when it last did.
-- Additive only: two new columns. They are filled in from the history already
-- there (applications rejected because of the blacklist, matched on the entry's
-- phone number or Andrew ID); applications whose details were already wiped
-- after the retention period can't be matched, so older counts may be low.
ALTER TABLE blacklist ADD COLUMN hits INTEGER NOT NULL DEFAULT 0;
ALTER TABLE blacklist ADD COLUMN last_hit_at TEXT;

UPDATE blacklist SET
  hits = (
    SELECT COUNT(DISTINCT a.id) FROM applications a JOIN events e ON e.application_id = a.id
    WHERE (e.action = 'blacklisted' OR (e.action = 'requested' AND e.detail LIKE 'Blacklisted%'))
      AND ((blacklist.kind = 'phone' AND a.phone = blacklist.value) OR (blacklist.kind = 'andrew_id' AND a.andrew_id = blacklist.value))
      AND (blacklist.group_jid IS NULL OR blacklist.group_jid = a.group_jid)
  ),
  last_hit_at = (
    SELECT MAX(e.at) FROM applications a JOIN events e ON e.application_id = a.id
    WHERE (e.action = 'blacklisted' OR (e.action = 'requested' AND e.detail LIKE 'Blacklisted%'))
      AND ((blacklist.kind = 'phone' AND a.phone = blacklist.value) OR (blacklist.kind = 'andrew_id' AND a.andrew_id = blacklist.value))
      AND (blacklist.group_jid IS NULL OR blacklist.group_jid = a.group_jid)
  );
