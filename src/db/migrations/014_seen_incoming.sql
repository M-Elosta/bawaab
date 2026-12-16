-- Incoming WhatsApp messages already handled, by a hash of the chat and WhatsApp's
-- own message ID (no names, numbers or text). WhatsApp can deliver the same message
-- again after a reconnect; a repeat is ignored. Rows older than 30 days are removed.
-- Additive only: one new table.
CREATE TABLE seen_incoming (
  key         TEXT PRIMARY KEY,
  received_at TEXT NOT NULL
);
CREATE INDEX seen_incoming_at ON seen_incoming (received_at);
