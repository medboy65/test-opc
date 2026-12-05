CREATE TABLE opportunity_preferences (
  account_id INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  preferences_json TEXT NOT NULL
);
