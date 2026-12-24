-- Stage 3 review fix B: the conversation turn lease lives in D1 (the source of truth),
-- fenced by a monotonically increasing token.
--
--   lease_owner       opaque holder id of the current turn / timer (NULL = free)
--   lease_expires_at  wall-clock ms; a lease past this instant may be taken by anyone
--   lease_fence       incremented on every acquisition AND on every takeover; a commit
--                     must present the fence it acquired, so an expired or superseded
--                     owner can never commit (see conversations/service.ts).
--
-- Every turn commit is ONE D1 batch (a transaction): its first statement is the
-- fenced state update, and every message / timeline / job / case row in the batch is
-- inserted or updated only if that fenced update took effect.

ALTER TABLE conversations ADD COLUMN lease_owner TEXT;
ALTER TABLE conversations ADD COLUMN lease_expires_at INTEGER;
ALTER TABLE conversations ADD COLUMN lease_fence INTEGER NOT NULL DEFAULT 0 CHECK (lease_fence >= 0);
