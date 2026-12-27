-- Stage 6: Ops console. Operator credentials (hashes only), the state a takeover interrupted,
-- and the indexes the console reads. 0001-0004 are never edited.

-- One high-entropy access key per operator, stored only as a keyed hash (the key itself is shown
-- once, at provisioning). session_epoch is bumped on logout / revocation: older cookies die.
CREATE TABLE operator_credentials (
  user_id          TEXT PRIMARY KEY,
  tenant_id        TEXT NOT NULL,
  access_key_hash  TEXT NOT NULL UNIQUE CHECK (length(access_key_hash) = 64),
  session_epoch    INTEGER NOT NULL DEFAULT 0 CHECK (session_epoch >= 0),
  created_at       INTEGER NOT NULL,
  FOREIGN KEY (tenant_id, user_id) REFERENCES users (tenant_id, id)
);

-- Release must restore what the takeover interrupted (an escalated conversation is not handed back to the agent).
ALTER TABLE conversations ADD COLUMN takeover_prior_state TEXT CHECK (takeover_prior_state IS NULL OR length(takeover_prior_state) <= 30);

CREATE INDEX ndr_cases_created ON ndr_cases (tenant_id, created_at);
-- Request-id de-duplication for operator sends and actions.
CREATE INDEX audit_events_target ON audit_events (tenant_id, action, target_id);
