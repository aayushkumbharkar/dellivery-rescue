-- Dellivery Rescue — initial D1 schema (Stage 1).
--
-- Conventions
--  * Timestamps are INTEGER epoch milliseconds (UTC). Business dates are IST strings.
--  * Tenant isolation: every tenant-owned table carries tenant_id, and references use
--    composite (tenant_id, id) foreign keys so a row can never point across tenants.
--  * Sensitive values are stored ONLY as application-layer AES-256-GCM ciphertext
--    ("v1.<iv>.<ct>", keys in platform secrets) or as keyed HMACs. No plaintext
--    phone, name, address, pincode, message body or TMS bearer key is stored.
--  * D1 is the source of truth. Durable Objects coordinate only.

-- Foreign keys are enforced by D1 by default (no PRAGMA needed).

-- ---------------------------------------------------------------- tenancy
CREATE TABLE tenants (
  id          TEXT PRIMARY KEY,
  kind        TEXT NOT NULL CHECK (kind IN ('production', 'evaluator')),
  name        TEXT NOT NULL,
  created_at  INTEGER NOT NULL
);

-- TMS bearer keys: ciphertext + HMAC fingerprint (lookup / rate-limit identity).
CREATE TABLE tms_credentials (
  id               TEXT PRIMARY KEY,
  tenant_id        TEXT NOT NULL REFERENCES tenants (id),
  key_fingerprint  TEXT NOT NULL UNIQUE CHECK (length(key_fingerprint) = 64),
  key_ciphertext   TEXT NOT NULL CHECK (key_ciphertext LIKE 'v1.%'),
  created_at       INTEGER NOT NULL,
  expires_at       INTEGER,
  revoked_at       INTEGER,
  UNIQUE (tenant_id, id)
);

CREATE TABLE brands (
  id          TEXT PRIMARY KEY,
  tenant_id   TEXT NOT NULL REFERENCES tenants (id),
  name        TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, name)
);

CREATE TABLE brand_configs (
  id           TEXT PRIMARY KEY,
  tenant_id    TEXT NOT NULL,
  brand_id     TEXT NOT NULL,
  version      INTEGER NOT NULL CHECK (version >= 1),
  config_json  TEXT NOT NULL CHECK (json_valid(config_json)),
  is_active    INTEGER NOT NULL DEFAULT 0 CHECK (is_active IN (0, 1)),
  created_by   TEXT,
  created_at   INTEGER NOT NULL,
  FOREIGN KEY (tenant_id, brand_id) REFERENCES brands (tenant_id, id),
  UNIQUE (tenant_id, brand_id, version)
);
CREATE UNIQUE INDEX brand_configs_one_active ON brand_configs (tenant_id, brand_id) WHERE is_active = 1;

-- Ops users (staff). Email kept only as an HMAC for login lookup.
CREATE TABLE users (
  id            TEXT PRIMARY KEY,
  tenant_id     TEXT NOT NULL REFERENCES tenants (id),
  email_hmac    TEXT NOT NULL CHECK (length(email_hmac) = 64),
  display_name  TEXT NOT NULL,
  role          TEXT NOT NULL CHECK (role IN ('ops_agent', 'ops_lead', 'admin')),
  created_at    INTEGER NOT NULL,
  disabled_at   INTEGER,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, email_hmac)
);

-- ---------------------------------------------------------------- customers
CREATE TABLE customers (
  id                  TEXT PRIMARY KEY,
  tenant_id           TEXT NOT NULL,
  brand_id            TEXT NOT NULL,
  name_ct             TEXT CHECK (name_ct IS NULL OR name_ct LIKE 'v1.%'),
  preferred_language  TEXT CHECK (preferred_language IS NULL OR preferred_language IN ('en', 'hi', 'hinglish', 'ta')),
  created_at          INTEGER NOT NULL,
  FOREIGN KEY (tenant_id, brand_id) REFERENCES brands (tenant_id, id),
  UNIQUE (tenant_id, id)
);

-- Lookup by keyed HMAC of the normalized phone, scoped to tenant + brand (D-2).
CREATE TABLE customer_identifiers (
  id               TEXT PRIMARY KEY,
  tenant_id        TEXT NOT NULL,
  brand_id         TEXT NOT NULL,
  customer_id      TEXT NOT NULL,
  kind             TEXT NOT NULL CHECK (kind IN ('phone')),
  identifier_hmac  TEXT NOT NULL CHECK (length(identifier_hmac) = 64),
  value_ct         TEXT NOT NULL CHECK (value_ct LIKE 'v1.%'),
  created_at       INTEGER NOT NULL,
  FOREIGN KEY (tenant_id, customer_id) REFERENCES customers (tenant_id, id),
  FOREIGN KEY (tenant_id, brand_id) REFERENCES brands (tenant_id, id),
  UNIQUE (tenant_id, brand_id, kind, identifier_hmac)
);

-- ---------------------------------------------------------------- shipments and cases
CREATE TABLE shipments (
  id                  TEXT PRIMARY KEY,
  tenant_id           TEXT NOT NULL,
  brand_id            TEXT NOT NULL,
  customer_id         TEXT,
  awb                 TEXT NOT NULL,
  status              TEXT NOT NULL,              -- last observed TMS status
  payment_mode        TEXT,
  cod_amount          REAL,
  address_ct          TEXT CHECK (address_ct IS NULL OR address_ct LIKE 'v1.%'),
  next_attempt_date   TEXT,
  next_attempt_slot   TEXT CHECK (next_attempt_slot IS NULL OR next_attempt_slot IN ('morning', 'afternoon', 'evening')),
  opted_out           INTEGER NOT NULL DEFAULT 0 CHECK (opted_out IN (0, 1)),
  rto_verified_at     INTEGER,
  last_read_at        INTEGER,
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL,
  FOREIGN KEY (tenant_id, brand_id) REFERENCES brands (tenant_id, id),
  FOREIGN KEY (tenant_id, customer_id) REFERENCES customers (tenant_id, id),
  UNIQUE (tenant_id, awb),
  UNIQUE (tenant_id, id)
);
CREATE INDEX shipments_awb ON shipments (awb);

-- RTO is terminal: once verified it cannot be cleared.
CREATE TRIGGER shipments_rto_terminal
BEFORE UPDATE OF rto_verified_at ON shipments
WHEN OLD.rto_verified_at IS NOT NULL AND NEW.rto_verified_at IS NOT OLD.rto_verified_at
BEGIN
  SELECT RAISE(ABORT, 'RTO_TERMINAL');
END;

CREATE TABLE ndr_cases (
  id                     TEXT PRIMARY KEY,
  tenant_id              TEXT NOT NULL,
  shipment_id            TEXT NOT NULL,
  ndr_id                 TEXT NOT NULL,
  attempt_no             INTEGER NOT NULL CHECK (attempt_no >= 1),
  reason_code            TEXT NOT NULL CHECK (reason_code IN
                           ('CUSTOMER_NOT_REACHABLE', 'ADDRESS_ISSUE', 'FUTURE_DELIVERY_REQUESTED', 'CUSTOMER_REFUSED', 'COD_NOT_READY')),
  courier_remark_masked  TEXT,
  attempted_at           TEXT NOT NULL,
  source                 TEXT NOT NULL CHECK (source IN ('poll', 'webhook', 'lookup', 'eval')),
  content_hash           TEXT NOT NULL CHECK (length(content_hash) = 64),
  status                 TEXT NOT NULL CHECK (status IN ('open', 'in_progress', 'resolved', 'escalated', 'closed')),
  outcome                TEXT,
  created_at             INTEGER NOT NULL,
  updated_at             INTEGER NOT NULL,
  FOREIGN KEY (tenant_id, shipment_id) REFERENCES shipments (tenant_id, id),
  UNIQUE (tenant_id, ndr_id),                    -- dedupe poll/webhook/lookup
  UNIQUE (tenant_id, shipment_id, attempt_no),   -- one case per failed attempt
  UNIQUE (tenant_id, id)
);
CREATE INDEX ndr_cases_status ON ndr_cases (tenant_id, status, updated_at);

-- ---------------------------------------------------------------- conversations
CREATE TABLE conversations (
  id                    TEXT PRIMARY KEY CHECK (length(id) >= 22),   -- >= 128-bit random, unguessable
  tenant_id             TEXT NOT NULL,
  case_id               TEXT NOT NULL,
  shipment_id           TEXT NOT NULL,
  channel               TEXT NOT NULL CHECK (channel IN ('chat', 'voice_sim', 'eval')),
  state                 TEXT NOT NULL CHECK (state IN ('opened', 'awaiting_reply', 'collecting_fields', 'awaiting_confirmation',
                          'executing', 'verified_closed', 'escalated', 'closed_polite', 'opted_out', 'human_takeover')),
  language              TEXT NOT NULL CHECK (language IN ('en', 'hi', 'hinglish', 'ta')),
  state_ct              TEXT CHECK (state_ct IS NULL OR state_ct LIKE 'v1.%'),   -- engine state incl. draft address
  takeover_operator_id  TEXT,
  takeover_epoch        INTEGER NOT NULL DEFAULT 0,
  reminder_count        INTEGER NOT NULL DEFAULT 0 CHECK (reminder_count BETWEEN 0 AND 1),
  last_inbound_at       INTEGER,
  last_outbound_at      INTEGER,
  created_at            INTEGER NOT NULL,
  updated_at            INTEGER NOT NULL,
  FOREIGN KEY (tenant_id, case_id) REFERENCES ndr_cases (tenant_id, id),
  FOREIGN KEY (tenant_id, shipment_id) REFERENCES shipments (tenant_id, id),
  FOREIGN KEY (tenant_id, takeover_operator_id) REFERENCES users (tenant_id, id),
  UNIQUE (tenant_id, id)
);
CREATE UNIQUE INDEX conversations_one_active_per_case ON conversations (tenant_id, case_id)
  WHERE state NOT IN ('verified_closed', 'escalated', 'closed_polite', 'opted_out');

-- Bodies are ciphertext; masked_body is the tokenized form (no PII) for Ops/eval views.
CREATE TABLE messages (
  id                 TEXT PRIMARY KEY,
  tenant_id          TEXT NOT NULL,
  conversation_id    TEXT NOT NULL,
  direction          TEXT NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  sender             TEXT NOT NULL CHECK (sender IN ('customer', 'agent', 'operator', 'system')),
  body_ct            TEXT NOT NULL CHECK (body_ct LIKE 'v1.%'),
  masked_body        TEXT,
  language           TEXT CHECK (language IS NULL OR language IN ('en', 'hi', 'hinglish', 'ta')),
  client_message_id  TEXT,
  created_at         INTEGER NOT NULL,
  FOREIGN KEY (tenant_id, conversation_id) REFERENCES conversations (tenant_id, id)
);
CREATE INDEX messages_conversation ON messages (tenant_id, conversation_id, created_at);
CREATE UNIQUE INDEX messages_dedupe ON messages (tenant_id, conversation_id, client_message_id)
  WHERE client_message_id IS NOT NULL;
CREATE TRIGGER messages_immutable BEFORE UPDATE ON messages
BEGIN
  SELECT RAISE(ABORT, 'MESSAGES_IMMUTABLE');
END;

-- ---------------------------------------------------------------- action ledger
CREATE TABLE shipment_actions (
  id               TEXT PRIMARY KEY,
  tenant_id        TEXT NOT NULL,
  shipment_id      TEXT NOT NULL,
  case_id          TEXT,
  awb              TEXT NOT NULL,
  action_type      TEXT NOT NULL CHECK (action_type IN ('reattempt', 'address_update', 'payment_mode', 'rto', 'opt_out')),
  action_version   INTEGER NOT NULL CHECK (action_version >= 1),
  idempotency_key  TEXT NOT NULL CHECK (idempotency_key LIKE 'dr1-%'),
  payload_hash     TEXT NOT NULL CHECK (length(payload_hash) = 64),
  payload_ct       TEXT CHECK (payload_ct IS NULL OR payload_ct LIKE 'v1.%'),
  status           TEXT NOT NULL CHECK (status IN ('pending', 'in_flight', 'unknown', 'verified', 'failed', 'cancelled', 'needs_human_review')),
  attempts         INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error_code  TEXT,
  created_by       TEXT NOT NULL CHECK (created_by IN ('agent', 'operator', 'system')),
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  verified_at      INTEGER,
  FOREIGN KEY (tenant_id, shipment_id) REFERENCES shipments (tenant_id, id),
  FOREIGN KEY (tenant_id, case_id) REFERENCES ndr_cases (tenant_id, id),
  UNIQUE (tenant_id, idempotency_key),
  UNIQUE (tenant_id, shipment_id, action_type, action_version)
);
CREATE INDEX shipment_actions_shipment ON shipment_actions (tenant_id, shipment_id, created_at);

-- At most one active (or verified) reattempt per shipment: the TMS would overwrite.
CREATE UNIQUE INDEX shipment_actions_one_active_reattempt ON shipment_actions (tenant_id, shipment_id)
  WHERE action_type = 'reattempt' AND status IN ('pending', 'in_flight', 'unknown', 'verified', 'needs_human_review');

-- Per-AWB serialization: one unresolved action at a time (opt-out is never queued).
CREATE UNIQUE INDEX shipment_actions_one_in_flight ON shipment_actions (tenant_id, shipment_id)
  WHERE status IN ('pending', 'in_flight', 'unknown') AND action_type <> 'opt_out';

-- No shipment mutation after a verified RTO (the TMS itself allows it).
CREATE TRIGGER shipment_actions_no_write_after_rto
BEFORE INSERT ON shipment_actions
WHEN EXISTS (SELECT 1 FROM shipment_actions
             WHERE tenant_id = NEW.tenant_id AND shipment_id = NEW.shipment_id
               AND action_type = 'rto' AND status = 'verified')
  OR EXISTS (SELECT 1 FROM shipments
             WHERE tenant_id = NEW.tenant_id AND id = NEW.shipment_id AND rto_verified_at IS NOT NULL)
BEGIN
  SELECT RAISE(ABORT, 'RTO_TERMINAL');
END;

-- No non-opt-out write after a verified opt-out (the TMS returns 409; we refuse first).
CREATE TRIGGER shipment_actions_no_write_after_opt_out
BEFORE INSERT ON shipment_actions
WHEN NEW.action_type <> 'opt_out'
 AND EXISTS (SELECT 1 FROM shipment_actions
             WHERE tenant_id = NEW.tenant_id AND shipment_id = NEW.shipment_id
               AND action_type = 'opt_out' AND status = 'verified')
BEGIN
  SELECT RAISE(ABORT, 'OPTED_OUT');
END;

-- An idempotency key stays bound to its payload forever.
CREATE TRIGGER shipment_actions_identity_immutable
BEFORE UPDATE OF tenant_id, shipment_id, awb, action_type, action_version, idempotency_key, payload_hash ON shipment_actions
WHEN NEW.tenant_id IS NOT OLD.tenant_id OR NEW.shipment_id IS NOT OLD.shipment_id OR NEW.awb IS NOT OLD.awb
  OR NEW.action_type IS NOT OLD.action_type OR NEW.action_version IS NOT OLD.action_version
  OR NEW.idempotency_key IS NOT OLD.idempotency_key OR NEW.payload_hash IS NOT OLD.payload_hash
BEGIN
  SELECT RAISE(ABORT, 'IDEMPOTENCY_BINDING_IMMUTABLE');
END;

-- Final statuses are final.
CREATE TRIGGER shipment_actions_final_status
BEFORE UPDATE OF status ON shipment_actions
WHEN OLD.status IN ('verified', 'failed', 'cancelled') AND NEW.status IS NOT OLD.status
BEGIN
  SELECT RAISE(ABORT, 'ACTION_STATUS_FINAL');
END;

-- ---------------------------------------------------------------- timeline and audit (append-only)
CREATE TABLE shipment_timeline (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id        TEXT NOT NULL,
  shipment_id      TEXT NOT NULL,
  case_id          TEXT,
  conversation_id  TEXT,
  event_type       TEXT NOT NULL CHECK (event_type IN ('ndr_ingested', 'conversation_started', 'message_inbound', 'message_outbound',
                     'intent_classified', 'readback_sent', 'customer_confirmed', 'policy_denied', 'action_pending', 'action_in_flight',
                     'action_unknown', 'action_verified', 'action_failed', 'action_needs_human_review', 'reminder_scheduled',
                     'reminder_sent', 'reminder_suppressed', 'escalated_to_ops', 'takeover_started', 'takeover_released',
                     'opt_out_recorded', 'conversation_closed', 'tms_event_observed', 'delivery_outcome')),
  actor            TEXT NOT NULL CHECK (actor IN ('system', 'agent', 'customer', 'operator', 'tms')),
  detail_json      TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(detail_json)),   -- ids/codes/counts only
  at               INTEGER NOT NULL,
  FOREIGN KEY (tenant_id, shipment_id) REFERENCES shipments (tenant_id, id),
  FOREIGN KEY (tenant_id, case_id) REFERENCES ndr_cases (tenant_id, id),
  FOREIGN KEY (tenant_id, conversation_id) REFERENCES conversations (tenant_id, id)
);
CREATE INDEX shipment_timeline_shipment ON shipment_timeline (tenant_id, shipment_id, at);
CREATE TRIGGER shipment_timeline_no_update BEFORE UPDATE ON shipment_timeline
BEGIN
  SELECT RAISE(ABORT, 'APPEND_ONLY');
END;
CREATE TRIGGER shipment_timeline_no_delete BEFORE DELETE ON shipment_timeline
BEGIN
  SELECT RAISE(ABORT, 'APPEND_ONLY');
END;

CREATE TABLE audit_events (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id    TEXT REFERENCES tenants (id),
  actor_type   TEXT NOT NULL CHECK (actor_type IN ('system', 'operator', 'agent', 'evaluator')),
  actor_id     TEXT,
  action       TEXT NOT NULL,
  target_type  TEXT,
  target_id    TEXT,
  detail_json  TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(detail_json)),
  at           INTEGER NOT NULL
);
CREATE INDEX audit_events_tenant ON audit_events (tenant_id, at);
CREATE TRIGGER audit_events_no_update BEFORE UPDATE ON audit_events
BEGIN
  SELECT RAISE(ABORT, 'APPEND_ONLY');
END;
CREATE TRIGGER audit_events_no_delete BEFORE DELETE ON audit_events
BEGIN
  SELECT RAISE(ABORT, 'APPEND_ONLY');
END;

-- ---------------------------------------------------------------- suppression (D-2)
-- Production: scope 'contact' = tenant + brand + HMAC(normalized phone); stops chat, reminders, voice.
-- Evaluator:  scope 'shipment', allowed ONLY for evaluator tenants (enforced below).
CREATE TABLE customer_opt_outs (
  id            TEXT PRIMARY KEY,
  tenant_id     TEXT NOT NULL,
  brand_id      TEXT NOT NULL,
  scope         TEXT NOT NULL CHECK (scope IN ('contact', 'shipment')),
  contact_hmac  TEXT CHECK (contact_hmac IS NULL OR length(contact_hmac) = 64),
  shipment_id   TEXT,
  source        TEXT NOT NULL CHECK (source IN ('stop_command', 'natural_language', 'operator', 'tms')),
  created_at    INTEGER NOT NULL,
  CHECK ((scope = 'contact' AND contact_hmac IS NOT NULL AND shipment_id IS NULL)
      OR (scope = 'shipment' AND shipment_id IS NOT NULL)),
  FOREIGN KEY (tenant_id, brand_id) REFERENCES brands (tenant_id, id),
  FOREIGN KEY (tenant_id, shipment_id) REFERENCES shipments (tenant_id, id)
);
CREATE UNIQUE INDEX customer_opt_outs_contact ON customer_opt_outs (tenant_id, brand_id, contact_hmac) WHERE scope = 'contact';
CREATE UNIQUE INDEX customer_opt_outs_shipment ON customer_opt_outs (tenant_id, shipment_id) WHERE scope = 'shipment';
CREATE TRIGGER customer_opt_outs_shipment_scope_evaluator_only
BEFORE INSERT ON customer_opt_outs
WHEN NEW.scope = 'shipment'
 AND (SELECT kind FROM tenants WHERE id = NEW.tenant_id) IS NOT 'evaluator'
BEGIN
  SELECT RAISE(ABORT, 'SHIPMENT_SCOPE_EVALUATOR_ONLY');
END;

-- ---------------------------------------------------------------- scheduling, polling, cost
-- Exactly one reminder and one escalation per conversation.
CREATE TABLE reminder_jobs (
  id               TEXT PRIMARY KEY,
  tenant_id        TEXT NOT NULL,
  conversation_id  TEXT NOT NULL,
  kind             TEXT NOT NULL CHECK (kind IN ('reminder', 'escalation')),
  due_at           INTEGER NOT NULL,
  status           TEXT NOT NULL CHECK (status IN ('scheduled', 'sent', 'suppressed', 'cancelled', 'escalated')),
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  FOREIGN KEY (tenant_id, conversation_id) REFERENCES conversations (tenant_id, id),
  UNIQUE (tenant_id, conversation_id, kind)
);
CREATE INDEX reminder_jobs_due ON reminder_jobs (status, due_at);

CREATE TABLE polling_checkpoints (
  tenant_id        TEXT NOT NULL REFERENCES tenants (id),
  feed             TEXT NOT NULL CHECK (feed IN ('ndr')),
  cursor_json      TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(cursor_json)),
  last_success_at  INTEGER,
  last_error_code  TEXT,
  updated_at       INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, feed)
);

CREATE TABLE cost_events (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id        TEXT NOT NULL REFERENCES tenants (id),
  conversation_id  TEXT,
  kind             TEXT NOT NULL CHECK (kind IN ('llm', 'tms_request', 'message', 'voice_sim')),
  provider         TEXT,
  model            TEXT,
  input_tokens     INTEGER NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  output_tokens    INTEGER NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  units            INTEGER NOT NULL DEFAULT 1 CHECK (units >= 0),
  cost_micro_usd   INTEGER NOT NULL DEFAULT 0 CHECK (cost_micro_usd >= 0),
  at               INTEGER NOT NULL
);
CREATE INDEX cost_events_tenant ON cost_events (tenant_id, at);
