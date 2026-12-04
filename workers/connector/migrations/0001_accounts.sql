-- Onhand accounts (workers/connector/src/accounts.mjs says what each is for).
-- Times are milliseconds since 1970. Secrets are stored as SHA-256 hashes.

CREATE TABLE users (
	id TEXT PRIMARY KEY,
	email TEXT NOT NULL UNIQUE,
	created_at INTEGER NOT NULL,
	last_seen_at INTEGER NOT NULL,
	-- Google's id for the person, when they have signed in with Google.
	google_sub TEXT UNIQUE,
	-- 1 for the reviewers' demo account, which answers with sample pages.
	demo INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE sessions (
	id_hash TEXT PRIMARY KEY,
	user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
	created_at INTEGER NOT NULL,
	expires_at INTEGER NOT NULL
);
CREATE INDEX sessions_user ON sessions(user_id);
CREATE INDEX sessions_expiry ON sessions(expires_at);

-- One row for each address a code was sent to. A used or replaced code leaves
-- the row, with an empty hash, for the hour's limit on sends.
CREATE TABLE email_codes (
	email TEXT PRIMARY KEY,
	code_hash TEXT NOT NULL,
	expires_at INTEGER NOT NULL,
	attempts INTEGER NOT NULL DEFAULT 0,
	window_start INTEGER NOT NULL,
	sent_count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE browsers (
	id TEXT PRIMARY KEY,
	user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
	key_hash TEXT NOT NULL,
	label TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	last_seen_at INTEGER NOT NULL
);
CREATE INDEX browsers_user ON browsers(user_id);

-- One-time grants for connecting a browser, each good for five minutes.
CREATE TABLE link_grants (
	grant_hash TEXT PRIMARY KEY,
	user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
	challenge TEXT NOT NULL,
	expires_at INTEGER NOT NULL
);

-- Whole-service counts for a day, for ceilings such as emails sent.
CREATE TABLE daily_counts (
	day TEXT NOT NULL,
	name TEXT NOT NULL,
	n INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY (day, name)
);
