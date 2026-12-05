-- Whether an app may highlight and add notes, as the person last chose it:
-- when they allowed the app, or since then on the account page. It is kept
-- by app, so one app connected twice has one answer. An app allowed before
-- this table has no row, and the scope of its tokens stands.
CREATE TABLE app_permissions (
	user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
	client_id TEXT NOT NULL,
	highlight INTEGER NOT NULL,
	updated_at INTEGER NOT NULL,
	PRIMARY KEY (user_id, client_id)
);
