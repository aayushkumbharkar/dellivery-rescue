-- Owner policies of 2026-12-27.
--
-- 1. An opt-out overrides every recovery write, whoever starts it (replaces Stage 2 P1). The claim is
--    refused here; ActionExecutor checks again immediately before each TMS write.
DROP TRIGGER shipment_actions_no_customer_write_after_opt_out;
CREATE TRIGGER shipment_actions_no_write_after_opt_out
BEFORE INSERT ON shipment_actions
WHEN NEW.action_type <> 'opt_out'
 AND EXISTS (SELECT 1 FROM shipment_actions
             WHERE tenant_id = NEW.tenant_id AND shipment_id = NEW.shipment_id
               AND action_type = 'opt_out' AND status = 'verified')
BEGIN
  SELECT RAISE(ABORT, 'OPTED_OUT');
END;

-- 2. An opt-out from a production customer with no phone on record is kept for the shipment. With a
--    phone it must be contact-scoped, so that it covers every shipment of the brand. (Evaluator
--    tenants stay shipment-scoped, D-2.)
DROP TRIGGER customer_opt_outs_shipment_scope_evaluator_only;
CREATE TRIGGER customer_opt_outs_shipment_scope_without_contact
BEFORE INSERT ON customer_opt_outs
WHEN NEW.scope = 'shipment' AND NEW.contact_hmac IS NOT NULL
 AND (SELECT kind FROM tenants WHERE id = NEW.tenant_id) IS NOT 'evaluator'
BEGIN
  SELECT RAISE(ABORT, 'SHIPMENT_SCOPE_NEEDS_NO_CONTACT');
END;

-- 3. When the customer's own opt-out was confirmed to them. NULL: not yet, so the next STOP is answered
--    once. Rows from before this migration are never confirmed again.
ALTER TABLE customer_opt_outs ADD COLUMN confirmed_at INTEGER;
UPDATE customer_opt_outs SET confirmed_at = created_at;

-- 4. Contact preferences that are not an opt-out. Same scope rules as customer_opt_outs.
--    no_call: phone calls only. hold: no message sent first. no_channel: one channel (code). frequency:
--    fewer messages (code). until_at NULL: no end is known; it never lapses by itself.
CREATE TABLE contact_preferences (
  id            TEXT PRIMARY KEY,
  tenant_id     TEXT NOT NULL,
  brand_id      TEXT NOT NULL,
  scope         TEXT NOT NULL CHECK (scope IN ('contact', 'shipment')),
  contact_hmac  TEXT CHECK (contact_hmac IS NULL OR length(contact_hmac) = 64),
  shipment_id   TEXT,
  kind          TEXT NOT NULL CHECK (kind IN ('no_call', 'hold', 'no_channel', 'frequency')),
  code          TEXT NOT NULL DEFAULT '',
  until_at      INTEGER,
  set_at        INTEGER NOT NULL,
  CHECK ((kind IN ('no_call', 'hold') AND code = '')
      OR (kind = 'no_channel' AND code IN ('whatsapp', 'sms', 'email'))
      OR (kind = 'frequency' AND code IN ('unclear', 'daily', 'weekly', 'important_only'))),
  CHECK ((scope = 'contact' AND contact_hmac IS NOT NULL AND shipment_id IS NULL)
      OR (scope = 'shipment' AND shipment_id IS NOT NULL)),
  FOREIGN KEY (tenant_id, brand_id) REFERENCES brands (tenant_id, id),
  FOREIGN KEY (tenant_id, shipment_id) REFERENCES shipments (tenant_id, id)
);
CREATE UNIQUE INDEX contact_preferences_contact ON contact_preferences (tenant_id, brand_id, contact_hmac, kind, CASE kind WHEN 'no_channel' THEN code ELSE '' END) WHERE scope = 'contact';
CREATE UNIQUE INDEX contact_preferences_shipment ON contact_preferences (tenant_id, shipment_id, kind, CASE kind WHEN 'no_channel' THEN code ELSE '' END) WHERE scope = 'shipment';
CREATE TRIGGER contact_preferences_shipment_scope_without_contact
BEFORE INSERT ON contact_preferences
WHEN NEW.scope = 'shipment' AND NEW.contact_hmac IS NOT NULL
 AND (SELECT kind FROM tenants WHERE id = NEW.tenant_id) IS NOT 'evaluator'
BEGIN
  SELECT RAISE(ABORT, 'SHIPMENT_SCOPE_NEEDS_NO_CONTACT');
END;

-- 5. Cron: finished actions whose outcome never reached the timeline (the Worker died in between).
CREATE INDEX shipment_actions_finished ON shipment_actions (updated_at) WHERE status IN ('verified', 'failed', 'cancelled', 'needs_human_review');

-- 6. When the customer last wrote, stored even if the message itself was refused (busy, TMS down) and never
--    stored: a confirmed write left behind by a dead Worker is not completed over a later message.
ALTER TABLE conversations ADD COLUMN customer_wrote_at INTEGER;

-- 7. When the turn (or operator request) behind an action began. Whatever the customer wrote after that is
--    later than the confirmation, even if it came before the ledger row was created.
ALTER TABLE shipment_actions ADD COLUMN requested_at INTEGER;
