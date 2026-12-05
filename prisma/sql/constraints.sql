-- Constraints Prisma's schema language cannot express. Appended to the init migration.
-- Each one protects a business invariant AT THE DATABASE, so no application bug or race can violate it.

-- INVARIANT: a candidate is never charged twice for one application.
-- At most one "live" exam-fee payment per application (INITIATED/PENDING/SUCCEEDED/WAIVED).
-- A FAILED attempt does not block a retry.
CREATE UNIQUE INDEX "Payment_one_live_exam_fee"
  ON app."Payment" ("applicationId")
  WHERE kind = 'EXAM_FEE' AND status IN ('INITIATED','PENDING','SUCCEEDED','WAIVED');

ALTER TABLE app."Payment" ADD CONSTRAINT "Payment_amount_nonneg" CHECK ("amountPaise" >= 0);
ALTER TABLE app."Payment" ADD CONSTRAINT "Payment_fee_amounts"
  CHECK ((kind = 'EXAM_FEE' AND "amountPaise" IN (0, 50000)) OR (kind = 'OBJECTION_FEE' AND "amountPaise" = 10000));
ALTER TABLE app."Refund" ADD CONSTRAINT "Refund_amount_fixed" CHECK ("amountPaise" IN (10000, 50000));

-- INVARIANT: capacity is never exceeded (even if two allocators race).
ALTER TABLE exam."CentreShiftCapacity" ADD CONSTRAINT "Capacity_not_exceeded"
  CHECK ("allocatedSeats" >= 0 AND "allocatedSeats" <= "generalSeats" + "accessibleSeats");
ALTER TABLE exam."CentreShiftCapacity" ADD CONSTRAINT "Capacity_nonneg" CHECK ("generalSeats" >= 0 AND "accessibleSeats" >= 0);

-- INVARIANT: each candidate holds exactly ONE active seat, and a physical seat is held by at most one candidate.
CREATE UNIQUE INDEX "SeatAllocation_one_active_per_application"
  ON exam."SeatAllocation" ("applicationId") WHERE status = 'ACTIVE';
CREATE UNIQUE INDEX "SeatAllocation_one_active_per_seat"
  ON exam."SeatAllocation" ("centreId", "shiftId", "seatNumber") WHERE status = 'ACTIVE';

-- INVARIANT: only one non-invalidated admit card version is current per application.
CREATE UNIQUE INDEX "AdmitCardVersion_one_current"
  ON exam."AdmitCardVersion" ("admitCardId") WHERE status IN ('PENDING','GENERATING','READY');

-- INVARIANT: answer key versions are IMMUTABLE (history can't be rewritten).
CREATE FUNCTION eval.forbid_mutation() RETURNS trigger AS $$
BEGIN RAISE EXCEPTION '% on %.% is not allowed: rows are immutable', TG_OP, TG_TABLE_SCHEMA, TG_TABLE_NAME; END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER answer_key_version_immutable BEFORE UPDATE OR DELETE ON eval."AnswerKeyVersion"
  FOR EACH ROW EXECUTE FUNCTION eval.forbid_mutation();
CREATE TRIGGER answer_key_question_immutable BEFORE UPDATE OR DELETE ON eval."AnswerKeyQuestion"
  FOR EACH ROW EXECUTE FUNCTION eval.forbid_mutation();
CREATE TRIGGER score_immutable BEFORE UPDATE OR DELETE ON eval."Score"
  FOR EACH ROW EXECUTE FUNCTION eval.forbid_mutation();
CREATE TRIGGER candidate_result_immutable BEFORE UPDATE OR DELETE ON eval."CandidateResult"
  FOR EACH ROW EXECUTE FUNCTION eval.forbid_mutation();
-- Payment transaction log is append-only.
CREATE FUNCTION app.forbid_mutation() RETURNS trigger AS $$
BEGIN RAISE EXCEPTION '% on %.% is not allowed: append-only', TG_OP, TG_TABLE_SCHEMA, TG_TABLE_NAME; END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER payment_tx_append_only BEFORE UPDATE OR DELETE ON app."PaymentTransaction"
  FOR EACH ROW EXECUTE FUNCTION app.forbid_mutation();

-- INVARIANT: a published revision's result rows can't change; only one active result per exam (PK) already.
ALTER TABLE eval."ResultRevision" ADD CONSTRAINT "ResultRevision_number_positive" CHECK ("revisionNumber" >= 1);

-- Query-path indexes (partial) for worker polling.
CREATE INDEX "Outbox_app_unpublished" ON app."OutboxEvent" ("createdAt") WHERE "publishedAt" IS NULL;
CREATE INDEX "Outbox_exam_unpublished" ON exam."OutboxEvent" ("createdAt") WHERE "publishedAt" IS NULL;
CREATE INDEX "Outbox_eval_unpublished" ON eval."OutboxEvent" ("createdAt") WHERE "publishedAt" IS NULL;
CREATE INDEX "Outbox_notify_unpublished" ON notify."OutboxEvent" ("createdAt") WHERE "publishedAt" IS NULL;
