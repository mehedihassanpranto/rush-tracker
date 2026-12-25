-- Consumption-based accounting, step 1 of 2: the new ledger entry types.
-- Enum values get their own migration so 000077 can use them (a value added
-- in a transaction can't be used until that transaction commits).
--
-- Existing types keep their names and take on these meanings:
--   LIMIT_APPROVAL      credit assignment (a top-up; no longer creates a due)
--   PAYMENT             payment received
--   PAYBACK             payment refund
--   ADJUSTMENT_DEBIT    billing adjustment, charge
--   ADJUSTMENT_CREDIT   billing adjustment, discount / write-off
--   REVERSAL            cancels the entry it names (reverses_entry_id)

alter type public.ledger_entry_type add value if not exists 'CREDIT_ASSIGNMENT';
alter type public.ledger_entry_type add value if not exists 'ASSIGNMENT_REVERSAL';
alter type public.ledger_entry_type add value if not exists 'CREDIT_TRANSFER_OUT';
alter type public.ledger_entry_type add value if not exists 'CREDIT_TRANSFER_IN';
alter type public.ledger_entry_type add value if not exists 'CREDIT_ADJUSTMENT';
alter type public.ledger_entry_type add value if not exists 'CREDIT_CONSUMPTION';
alter type public.ledger_entry_type add value if not exists 'USAGE_REVERSAL';
alter type public.ledger_entry_type add value if not exists 'PAYMENT_ALLOCATION';
alter type public.ledger_entry_type add value if not exists 'ADVANCE_ADJUSTMENT_OUT';
alter type public.ledger_entry_type add value if not exists 'ADVANCE_ADJUSTMENT_IN';
