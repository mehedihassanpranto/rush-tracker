-- Pay back (owner, 2026-12-22): money the agency hands back to a client who
-- holds a credit balance — e.g. the unused balance on its ad accounts when it
-- stops. A payback is a ledger DEBIT (it brings the client's credit back
-- towards zero), recorded in dollars with the taka actually paid and the rate.
--
-- A new enum value has to be committed before anything can use it, so it gets
-- its own migration; 000074 adds the functions that write it.

alter type public.ledger_entry_type add value if not exists 'PAYBACK';
