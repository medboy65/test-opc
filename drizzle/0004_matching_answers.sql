CREATE TABLE matching_answers (
  account_id INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  answers_json TEXT NOT NULL
);
