-- Stage 3: case eligibility and quarantine (R1-R3), persistent conversations,
-- per-conversation TMS credential reference, message ordering.
-- 0001 and 0002 are never edited. Two tables are REBUILT (SQLite cannot alter a
-- CHECK constraint): every row is copied, no column is dropped, and foreign
-- keys are re-checked when the migration transaction ends. The schema has no
-- ON DELETE CASCADE, so dropping a parent during the rebuild cannot delete
-- child rows.

PRAGMA defer_foreign_keys = on;

-- ---------------------------------------------------------------- 1. ndr_cases (rebuilt)
-- R2: an NDR with an unfamiliar, empty or malformed reason code is STORED with
-- reason_code = 'UNKNOWN' and the original value in reason_code_raw (bounded,
-- PII-scrubbed), and is always an Ops item. It can never be eligible.
-- R1/R3: eligibility is recorded per case (decided on fresh TMS reads at
-- outreach time; 'needs_ops_review' at ingestion for unknown reasons and
-- missing contact identities).
CREATE TABLE ndr_cases_new (
  id                      TEXT PRIMARY KEY,
  tenant_id               TEXT NOT NULL,
  shipment_id             TEXT NOT NULL,
  ndr_id                  TEXT NOT NULL,
  attempt_no              INTEGER NOT NULL CHECK (attempt_no >= 1),
  reason_code             TEXT NOT NULL CHECK (reason_code IN
                            ('CUSTOMER_NOT_REACHABLE', 'ADDRESS_ISSUE', 'FUTURE_DELIVERY_REQUESTED', 'CUSTOMER_REFUSED', 'COD_NOT_READY', 'UNKNOWN')),
  reason_code_raw         TEXT CHECK (reason_code_raw IS NULL OR length(reason_code_raw) <= 64),
  courier_remark_masked   TEXT,
  attempted_at            TEXT NOT NULL,
  source                  TEXT NOT NULL CHECK (source IN ('poll', 'webhook', 'lookup', 'eval')),
  content_hash            TEXT NOT NULL CHECK (length(content_hash) = 64),
  status                  TEXT NOT NULL CHECK (status IN ('open', 'in_progress', 'resolved', 'escalated', 'closed', 'needs_ops_review')),
  outcome                 TEXT,
  tms_status              TEXT CHECK (tms_status IS NULL OR tms_status IN ('open', 'closed')),
  tms_status_observed_at  INTEGER,
  eligibility             TEXT NOT NULL DEFAULT 'unchecked' CHECK (eligibility IN ('unchecked', 'eligible', 'ineligible', 'needs_ops_review')),
  eligibility_code        TEXT CHECK (eligibility_code IS NULL OR length(eligibility_code) <= 40),
  eligibility_checked_at  INTEGER,
  created_at              INTEGER NOT NULL,
  updated_at              INTEGER NOT NULL,
  CHECK (reason_code <> 'UNKNOWN' OR eligibility = 'needs_ops_review'),
  FOREIGN KEY (tenant_id, shipment_id) REFERENCES shipments (tenant_id, id),
  UNIQUE (tenant_id, ndr_id),
  UNIQUE (tenant_id, shipment_id, attempt_no),
  UNIQUE (tenant_id, id)
);
INSERT INTO ndr_cases_new (id, tenant_id, shipment_id, ndr_id, attempt_no, reason_code, reason_code_raw, courier_remark_masked, attempted_at, source,
                           content_hash, status, outcome, tms_status, tms_status_observed_at, eligibility, eligibility_code, eligibility_checked_at,
                           created_at, updated_at)
  SELECT id, tenant_id, shipment_id, ndr_id, attempt_no, reason_code, NULL, courier_remark_masked, attempted_at, source,
         content_hash, status, outcome, tms_status, tms_status_observed_at, 'unchecked', NULL, NULL, created_at, updated_at
  FROM ndr_cases;
DROP TABLE ndr_cases;
ALTER TABLE ndr_cases_new RENAME TO ndr_cases;
CREATE INDEX ndr_cases_status ON ndr_cases (tenant_id, status, updated_at);
-- The Ops queue (Stage 6 console reads this).
CREATE INDEX ndr_cases_ops_queue ON ndr_cases (tenant_id, updated_at) WHERE eligibility = 'needs_ops_review';

-- ---------------------------------------------------------------- 2. conversations (rebuilt)
-- New states: 'ineligible' and 'needs_ops_review' (non-outbound conversations for
-- cases that fail eligibility). New columns hold the persistent workflow state;
-- PII stays in ciphertext columns (state_ct, customer_ct). credential_id binds a
-- conversation to the exact TMS key it was opened with (same tenant enforced by
-- the composite foreign key).
CREATE TABLE conversations_new (
  id                     TEXT PRIMARY KEY CHECK (length(id) >= 22),
  tenant_id              TEXT NOT NULL,
  case_id                TEXT NOT NULL,
  shipment_id            TEXT NOT NULL,
  channel                TEXT NOT NULL CHECK (channel IN ('chat', 'voice_sim', 'eval')),
  state                  TEXT NOT NULL CHECK (state IN ('opened', 'awaiting_reply', 'collecting_fields', 'awaiting_confirmation',
                           'executing', 'verified_closed', 'escalated', 'closed_polite', 'opted_out', 'human_takeover',
                           'ineligible', 'needs_ops_review')),
  language               TEXT NOT NULL CHECK (language IN ('en', 'hi', 'hinglish', 'ta')),
  script                 TEXT CHECK (script IS NULL OR script IN ('latin', 'devanagari', 'tamil')),
  state_ct               TEXT CHECK (state_ct IS NULL OR state_ct LIKE 'v1.%'),
  customer_ct            TEXT CHECK (customer_ct IS NULL OR customer_ct LIKE 'v1.%'),
  brand_id               TEXT,
  credential_id          TEXT,
  contact_hmac           TEXT CHECK (contact_hmac IS NULL OR length(contact_hmac) = 64),
  reason_code            TEXT,
  eligibility_code       TEXT CHECK (eligibility_code IS NULL OR length(eligibility_code) <= 40),
  workflow_stage         TEXT CHECK (workflow_stage IS NULL OR length(workflow_stage) <= 40),
  awaiting_field         TEXT CHECK (awaiting_field IS NULL OR awaiting_field IN ('line1', 'landmark', 'pincode')),
  collected_fields_json  TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(collected_fields_json)),
  confirmation_status    TEXT NOT NULL DEFAULT 'none' CHECK (confirmation_status IN ('none', 'awaiting', 'confirmed', 'declined')),
  reminder_status        TEXT NOT NULL DEFAULT 'none' CHECK (reminder_status IN ('none', 'scheduled', 'sent', 'escalated', 'suppressed', 'cancelled')),
  takeover_operator_id   TEXT,
  takeover_epoch         INTEGER NOT NULL DEFAULT 0,
  takeover_at            INTEGER,
  reminder_count         INTEGER NOT NULL DEFAULT 0 CHECK (reminder_count BETWEEN 0 AND 1),
  last_inbound_at        INTEGER,
  last_outbound_at       INTEGER,
  version                INTEGER NOT NULL DEFAULT 0 CHECK (version >= 0),
  created_at             INTEGER NOT NULL,
  updated_at             INTEGER NOT NULL,
  FOREIGN KEY (tenant_id, case_id) REFERENCES ndr_cases (tenant_id, id),
  FOREIGN KEY (tenant_id, shipment_id) REFERENCES shipments (tenant_id, id),
  FOREIGN KEY (tenant_id, takeover_operator_id) REFERENCES users (tenant_id, id),
  FOREIGN KEY (tenant_id, brand_id) REFERENCES brands (tenant_id, id),
  FOREIGN KEY (tenant_id, credential_id) REFERENCES tms_credentials (tenant_id, id),
  UNIQUE (tenant_id, id)
);
INSERT INTO conversations_new (id, tenant_id, case_id, shipment_id, channel, state, language, state_ct, takeover_operator_id, takeover_epoch,
                               reminder_count, last_inbound_at, last_outbound_at, created_at, updated_at)
  SELECT id, tenant_id, case_id, shipment_id, channel, state, language, state_ct, takeover_operator_id, takeover_epoch,
         reminder_count, last_inbound_at, last_outbound_at, created_at, updated_at
  FROM conversations;
DROP TABLE conversations;
ALTER TABLE conversations_new RENAME TO conversations;
CREATE UNIQUE INDEX conversations_one_active_per_case ON conversations (tenant_id, case_id)
  WHERE state NOT IN ('verified_closed', 'escalated', 'closed_polite', 'opted_out', 'ineligible', 'needs_ops_review');
CREATE INDEX conversations_case ON conversations (tenant_id, case_id, created_at);

-- ---------------------------------------------------------------- 3. message order
-- Turns are serialized per conversation, so seq = max + 1 is assigned in the INSERT.
ALTER TABLE messages ADD COLUMN seq INTEGER NOT NULL DEFAULT 0 CHECK (seq >= 0);
CREATE UNIQUE INDEX messages_seq ON messages (tenant_id, conversation_id, seq) WHERE seq > 0;

-- ---------------------------------------------------------------- 4. reminder jobs: due scan
CREATE INDEX reminder_jobs_scheduled_due ON reminder_jobs (due_at) WHERE status = 'scheduled';

-- ---------------------------------------------------------------- 5. credential activation (R4)
-- A tenant may hold several keys (rotation, explicit multi-key association).
-- The key configured most recently is the tenant's active key; the tenant id
-- itself never depends on any key.
ALTER TABLE tms_credentials ADD COLUMN activated_at INTEGER;
