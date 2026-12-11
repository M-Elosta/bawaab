-- 005: imports waiting for confirmation (upload -> preview -> confirm).
CREATE TABLE pending_imports (
  id         INTEGER PRIMARY KEY,
  kind       TEXT NOT NULL CHECK (kind IN ('blacklist','settings')),
  payload    TEXT NOT NULL,   -- the checked contents, as JSON
  created_at TEXT NOT NULL
);
