-- The dashboard has no sign-in any more (it is only reachable on the server and over
-- Tailscale). The old login sessions and the password fingerprint are no longer used.
DROP TABLE IF EXISTS sessions;
DELETE FROM meta WHERE key = 'password_fingerprint';
