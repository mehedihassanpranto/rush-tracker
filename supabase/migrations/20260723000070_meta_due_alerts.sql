-- Meta Due alerts (2026-11-29, owner's request): Telegram is told each time an
-- ad account's Meta Due (Meta's own `balance`, meta_balance) reaches a new $50
-- step — $50, $100, $150 … — and the red mark starts at $50.
--
-- meta_due_alerted_step remembers the last step alerted (0 = under $50), so a
-- step alerts once however often the figures are refreshed; when Meta charges
-- the bill and the due drops, the step drops with it and the next climb
-- alerts again. Written only by the server (service role), with a
-- compare-and-set on the old value so two refreshes at once alert once.
--
-- Additive and backward-compatible: old code never reads the column. Starts
-- at 0 everywhere, so the first check after release reports accounts already
-- over $50 once, at their current step.

alter table public.ad_accounts
  add column if not exists meta_due_alerted_step integer not null default 0;

alter table public.ad_accounts
  drop constraint if exists ad_accounts_meta_due_alerted_step_check;
alter table public.ad_accounts
  add constraint ad_accounts_meta_due_alerted_step_check check (meta_due_alerted_step >= 0);

comment on column public.ad_accounts.meta_due_alerted_step is
  'Last $50 step of Meta Due sent to Telegram (0 = under $50). See src/lib/meta/meta-due-alert.ts.';
