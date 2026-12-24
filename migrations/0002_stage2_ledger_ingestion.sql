-- Stage 2: ledger semantics fixes, durable action metadata, NDR ingestion state,
-- webhook receipts, credential key versions. 0001 is never edited.

-- ---------------------------------------------------------------- 1. Opt-out narrowed
-- A verified opt-out blocks NEW customer-initiated recovery writes only. It must not block
-- recording the opt-out, status sync, audit/timeline, or completion of an already-running
-- action (UPDATEs are never blocked). Operator-initiated actions remain possible.
DROP TRIGGER shipment_actions_no_write_after_opt_out;
CREATE TRIGGER shipment_actions_no_customer_write_after_opt_out
BEFORE INSERT ON shipment_actions
WHEN NEW.action_type IN ('reattempt', 'address_update', 'payment_mode', 'rto')
 AND NEW.created_by <> 'operator'
 AND EXISTS (SELECT 1 FROM shipment_actions
             WHERE tenant_id = NEW.tenant_id AND shipment_id = NEW.shipment_id
               AND action_type = 'opt_out' AND status = 'verified')
BEGIN
  SELECT RAISE(ABORT, 'OPTED_OUT');
END;

-- ---------------------------------------------------------------- 2. RTO terminal, but opt-out still recordable
DROP TRIGGER shipment_actions_no_write_after_rto;
CREATE TRIGGER shipment_actions_no_write_after_rto
BEFORE INSERT ON shipment_actions
WHEN NEW.action_type <> 'opt_out'
 AND (EXISTS (SELECT 1 FROM shipment_actions
              WHERE tenant_id = NEW.tenant_id AND shipment_id = NEW.shipment_id
                AND action_type = 'rto' AND status = 'verified')
   OR EXISTS (SELECT 1 FROM shipments
              WHERE tenant_id = NEW.tenant_id AND id = NEW.shipment_id AND rto_verified_at IS NOT NULL))
BEGIN
  SELECT RAISE(ABORT, 'RTO_TERMINAL');
END;

-- ---------------------------------------------------------------- 3. Reattempt lifecycle
-- A verified reattempt stays verified forever (history), but it stops being the shipment's
-- ACTIVE booking once consumed: the courier made the attempt (a newer NDR attempt arrived)
-- or the shipment progressed. consumed_at is set once and never cleared.
ALTER TABLE shipment_actions ADD COLUMN consumed_at INTEGER;
DROP INDEX shipment_actions_one_active_reattempt;
CREATE UNIQUE INDEX shipment_actions_one_active_reattempt ON shipment_actions (tenant_id, shipment_id)
  WHERE action_type = 'reattempt'
    AND status IN ('pending', 'in_flight', 'unknown', 'verified', 'needs_human_review')
    AND consumed_at IS NULL;
CREATE TRIGGER shipment_actions_consumed_once
BEFORE UPDATE OF consumed_at ON shipment_actions
WHEN OLD.consumed_at IS NOT NULL AND NEW.consumed_at IS NOT OLD.consumed_at
BEGIN
  SELECT RAISE(ABORT, 'CONSUMED_IMMUTABLE');
END;

-- One opt-out action per shipment (it is excluded from the in-flight serialization index).
CREATE UNIQUE INDEX shipment_actions_one_opt_out ON shipment_actions (tenant_id, shipment_id)
  WHERE action_type = 'opt_out' AND status IN ('pending', 'in_flight', 'unknown', 'verified', 'needs_human_review');

-- ---------------------------------------------------------------- 4. Durable action metadata
-- lease_until: cross-instance claim lease; an expired lease on an unresolved action is
-- recovered by reconciliation (read before any retry), never by a blind resend.
ALTER TABLE shipment_actions ADD COLUMN lease_until INTEGER;
-- Sanitized per-attempt transport metadata: [{n, at, outcome, status, code, latencyMs, replayed}]
ALTER TABLE shipment_actions ADD COLUMN attempts_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(attempts_json));
-- Verification evidence: field NAMES checked/mismatched + observed status (no values).
ALTER TABLE shipment_actions ADD COLUMN verification_json TEXT CHECK (verification_json IS NULL OR json_valid(verification_json));
ALTER TABLE shipment_actions ADD COLUMN review_reason TEXT;
CREATE INDEX shipment_actions_unresolved ON shipment_actions (status, lease_until)
  WHERE status IN ('pending', 'in_flight', 'unknown');

-- ---------------------------------------------------------------- 5. NDR case TMS status
ALTER TABLE ndr_cases ADD COLUMN tms_status TEXT CHECK (tms_status IS NULL OR tms_status IN ('open', 'closed'));
ALTER TABLE ndr_cases ADD COLUMN tms_status_observed_at INTEGER;

-- ---------------------------------------------------------------- 6. Polling checkpoints (rebuilt; 0001's table was never used)
DROP TABLE polling_checkpoints;
CREATE TABLE polling_checkpoints (
  tenant_id               TEXT NOT NULL REFERENCES tenants (id),
  feed                    TEXT NOT NULL CHECK (feed IN ('ndr_open', 'ndr_closed')),
  status                  TEXT NOT NULL DEFAULT 'idle' CHECK (status IN ('idle', 'scanning', 'error')),
  current_page            INTEGER NOT NULL DEFAULT 1 CHECK (current_page >= 1),
  scan_started_at         INTEGER,
  last_success_at         INTEGER,      -- last page durably processed
  last_completed_scan_at  INTEGER,      -- last time next_page = null was reached
  next_run_after          INTEGER,
  lease_owner             TEXT,
  lease_until             INTEGER,
  consecutive_errors      INTEGER NOT NULL DEFAULT 0,
  last_error_code         TEXT,
  -- current-scan counters
  pages_fetched           INTEGER NOT NULL DEFAULT 0,
  records_processed       INTEGER NOT NULL DEFAULT 0,
  records_new             INTEGER NOT NULL DEFAULT 0,
  duplicates              INTEGER NOT NULL DEFAULT 0,
  invalid_records         INTEGER NOT NULL DEFAULT 0,
  retries                 INTEGER NOT NULL DEFAULT 0,
  rate_wait_ms            INTEGER NOT NULL DEFAULT 0,
  last_total              INTEGER,      -- `total` reported by the TMS on the last page
  last_scan_json          TEXT CHECK (last_scan_json IS NULL OR json_valid(last_scan_json)),
  updated_at              INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, feed)
);

-- ---------------------------------------------------------------- 7. Webhook receipts (no raw bodies: they may contain PII)
CREATE TABLE webhook_events (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id     TEXT REFERENCES tenants (id),
  received_at   INTEGER NOT NULL,
  body_sha256   TEXT CHECK (body_sha256 IS NULL OR length(body_sha256) = 64),
  body_bytes    INTEGER NOT NULL DEFAULT 0,
  awb           TEXT,
  outcome       TEXT NOT NULL CHECK (outcome IN ('ingested', 'duplicate', 'not_found', 'ignored', 'invalid', 'tms_error')),
  detail_code   TEXT,
  processed_at  INTEGER
);
CREATE INDEX webhook_events_tenant ON webhook_events (tenant_id, received_at);

-- ---------------------------------------------------------------- 8. Credential key versions (rotation)
ALTER TABLE tms_credentials ADD COLUMN key_version INTEGER NOT NULL DEFAULT 1 CHECK (key_version >= 1);
