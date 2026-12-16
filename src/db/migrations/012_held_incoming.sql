-- "Reply to messages and requests" switched off on the Status page: incoming
-- messages and join requests are kept here, untouched, and handled in order when
-- it's switched back on (then deleted). Nothing is lost while it's off.
-- Additive only: one new table.
CREATE TABLE held_incoming (
  id          INTEGER PRIMARY KEY,
  -- 'text' (a private message) or 'join' (a join request event).
  kind        TEXT NOT NULL CHECK (kind IN ('text', 'join')),
  -- The event as JSON. A message's text is capped like any stored message.
  payload     TEXT NOT NULL,
  received_at TEXT NOT NULL
);
