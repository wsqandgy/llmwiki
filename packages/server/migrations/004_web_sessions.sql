-- Browser sessions of the web interface.
--
-- A session stands for a person who signed in with an agent's access token, and then has
-- exactly what that token has, or for the administrator, who signed in with the password
-- set on the server. Only a digest of the cookie value is kept: reading this table does
-- not let anyone take over a session.

CREATE TABLE web_sessions (
  -- SHA-256 of the cookie value.
  id_hash       TEXT PRIMARY KEY,
  kind          TEXT NOT NULL CHECK (kind IN ('agent', 'admin')),
  -- The credential a person signed in with. Revoking it ends the session on the next request.
  credential_id TEXT REFERENCES credentials (id),
  -- Sent back by the page in a header with every change; a request from another site cannot know it.
  csrf          TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  last_seen_at  TEXT NOT NULL,
  -- The latest the session may live, however much it is used.
  expires_at    TEXT NOT NULL,
  CHECK ((kind = 'agent') = (credential_id IS NOT NULL))
) STRICT, WITHOUT ROWID;

CREATE INDEX web_sessions_by_credential ON web_sessions (credential_id);
