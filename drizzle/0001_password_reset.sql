CREATE TABLE password_resets (
  token_hash TEXT PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX password_resets_account ON password_resets(account_id);
--> statement-breakpoint
CREATE INDEX password_resets_expiry ON password_resets(expires_at);
