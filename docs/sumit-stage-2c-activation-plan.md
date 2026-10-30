# SUMIT automatic billing - the tested package, the gaps, and ONE activation plan for approval

Status: everything below is **built and tested locally only** (a throw-away local Postgres + a mock of SUMIT). Nothing was applied to the live database, nothing was sent to SUMIT, nothing was pushed or deployed, no schedule exists and no environment variable was set. This document is what needs your approval; it is also the list of what is NOT done.

## 1. The package (what exists, all committed locally)

| Area | What it does | Where |
|---|---|---|
| Pure rules | prices (launch year, hold), due charge, outcome, cancel, stale claims, customer view, notice texts | `src/domain/billing/*` |
| Database (3 migrations, NOT applied) | kill switch, attempts ledger, claim under row lock, atomic outcome, reconciliation evidence, **card replacement, stored customer confirmation, cancellation, notice outbox** | `supabase/pending-migrations/20261026…`, `20261027…`, `20261028000000_billing_customer_flows.sql` (+ rollback files outside the folder) |
| Charge runner | claim -> mark request -> ONE charge -> record answer -> apply outcome; shared by the schedule and by the customer's confirmed resume; no retry anywhere | `src/lib/billing/charge-runner.ts` (`executeCharge`) |
| Scheduler endpoint | `POST /api/billing/run`; off by default; no cron; bearer secret; also delivers customer notices | `src/lib/billing/billing-endpoint.ts`, `src/app/api/billing/run/route.ts` |
| Admin | `/admin/billing`: open/uncertain charges, reconcile (read only), record a payment with proof, release with a note, notice outbox status | `src/app/admin/(protected)/billing/*` |
| Customer | on "המנוי שלי": replace card, confirm a resume (two steps), cancel | `src/components/business-dashboard/SumitBillingPanel`, `src/app/business/dashboard/sumit-subscription-actions.ts` |
| Notices | failed charge (queued in the SAME transaction as the failure), end of grace, cancellation; sent only when an email provider confirms | `src/domain/billing/notices.ts`, `src/lib/billing/deliver-notices.ts` |

### Policies as implemented (all already approved by you)
- **C / D (recovery):** after a confirmed failure nothing is charged again by the schedule. The customer must (1) replace the card, then (2) confirm the exact amount (a checkbox + a button that shows the amount). The database stores the confirmation (single use, 24 hours, exactly that amount, newer than the card update, which is newer than the last failure) and the claim refuses without it - the application cannot bypass it. A second failure needs the card replaced again.
- **E (cancel):** access to the end of what was paid (trial end / paid period end / grace end), content kept, no automatic refund, `next_billing_at` cleared. Cancelling is open to every owner of a SUMIT subscription (no allow-list).
- **H (notices):** the failure notice cannot be forgotten: it is written by the same database transaction that records the failure.
- **I / J:** as in `docs/sumit-stage-2c-plan.md` §5.

### Two real defects found by the new tests and fixed in the migration (worth knowing)
1. **Cancel vs. a charge already in flight.** The runner decides with the state it read before; if the customer cancelled in between, the outcome would have flipped the subscription back to `active`. Now `apply_charge_outcome` leaves a canceled subscription untouched (the payment is recorded and flagged "charged after cancel"; a failure opens no grace and queues no notice).
2. **Clock skew between the app and the database.** "The card is newer than the failure" compared timestamps from two clocks. Failure times now come from the database clock (like the card update and the confirmation); the customer page also tolerates a few milliseconds of difference.

## 2. Evidence
- Unit and static tests: see the final report (all passing).
- Isolated real-Postgres suite (`npm run billing:db-test`, 100+ tests, repeated runs): the whole recovery (decline -> card -> confirmation -> one charge -> active), a decline of the confirmed retry, an unclear answer, a double click (ONE charge), cancel (trial / grace / active / races with the scheduler), the notice outbox (honest "pending" with no provider, exactly-once with two senders, retries then stop), the endpoint end to end, and UP -> DOWN -> DOWN restoring each earlier schema exactly.
- Failure logs of that suite: `scripts/billing-db-test/output/diagnostics.log` (git-ignored).

## 3. Gaps that remain (not done, and why)
1. **Customer notices are connected to Resend but SWITCHED OFF, and the whole path is not yet proven.** One real test email was sent and received (2026-10-30, see `docs/resend-verification.md`), which proves the key, the verified domain `updates.neveshamir.co.il`, the sender and a readable Hebrew message. It does not prove the notice path (outbox -> real sender -> row marked sent), which has been tested only against a local fake of Resend. So `EMAIL_NOTICES_ENABLED` (off unless exactly `true`), the notice outbox and `customer_failure_notices_ready` all stay OFF until the integrated check of step 4 passes; `customer_failure_notices_ready` also blocks any REAL (production) charge. A Test-organization (`test` environment) run does not need it. Delivery is at least once, not exactly once: Resend's idempotency key only absorbs a repeat within 24 hours and only for an unchanged message (details in `docs/resend-verification.md` §3).
2. **No scheduler is wired** (see decision Q1).
3. **The migrations are not applied, so the new screens could not be checked against real data in a browser.** They are covered by render tests (every panel state), static guards and the database tests, not by a visual check.
4. **`first_charge_window_days` (3) is NOT approved** - the value is only a placeholder default (explanation in `docs/sumit-stage-2c-plan.md` §2.11).
5. Supabase's generated types are not regenerated (the stores use a narrow rpc type until the migrations exist).
6. A customer who is MORE than one period behind (e.g. 40 days past due on a monthly plan) is sent to the team by design (engineering default 2); there is no self-service for that case yet.
7. The post-launch-year price is undefined, so such a charge is held (our hold) - unchanged.
8. Recipients of notices: the owner's account email only (no separate billing email).
9. The card form itself is the existing, verified SUMIT form; replacing a card was verified in the lab earlier, but the full replace-then-resume has not run against SUMIT Test yet (plan step 5).

## 4. Questions - product decisions only (everything else I decided)
- **Q1. What runs the schedule?** Options: (a) **Vercel Cron** - the simplest, but a cron needs to call every 5-15 minutes (plans differ: the free plan allows once a day) and it sends a GET with its own secret, so a small GET variant of the endpoint would be added; (b) **a GitHub Actions schedule** calling the POST with the bearer secret; (c) **Supabase pg_cron + pg_net** (pg_cron already runs the hourly trial job; pg_net would have to be enabled). Recommendation: (a) if your Vercel plan allows a 15-minute cron, otherwise (b).
- **Q2. `first_charge_window_days`**: keep 3, or 1 / 7? (and: add an admin alert when a trial expires with no charge attempt - recommended, small change to `expire_due_trials`).
- **Q3. Notice wording / sender name** - the texts are in `src/domain/billing/notices.ts`; approve or edit before they can reach customers.
- **Q4. Who may use "update card / resume" beyond the test allow-list (SUMIT_TEST_EMAILS)?** Today both are limited to the test list (like the registration experiment); widening is a one-line, separate decision at pilot time.

## 5. Activation plan (each step needs your explicit approval; nothing before step 1 touches anything live)
**Step 1 - decisions:** answer Q1-Q4.
**Step 2 - apply to the shared database (quiet window, nothing else deploying).** The database is shared by Preview and the live site, so this is a change to production data structures even though billing stays off:
 1. back up the three function bodies and the `business_subscriptions` / `billing_*` tables (read-only export);
 2. apply `20261026…`, then `20261027…`, then `20261028…` one at a time, each in its own transaction, checking after each (the rollback files are ready and were tested);
 3. run the guarded back-fill `…MANUAL-DATA-FIX.sql` (shows a preview and an expected count first);
 4. verify: `billing_settings.automatic_billing_enabled = false`, the hourly job still expires trials exactly as before (the replaced `expire_due_trials` is identical while billing is off), the live site and the admin work.
**Step 3 - deploy the code to Preview only** (push to `sumit-preview`): the screens appear; the endpoint stays 404 (no env vars).
**Step 4 - Preview end to end on the SUMIT Test organization, one dedicated test business** (billing enabled for that business only, `pilot_only = true`): first charge; the same run twice and two at once (one charge); a declined charge (card removed at SUMIT) -> grace -> replace card -> confirm -> one charge -> active; cancel; reconcile an injected uncertain result. About 25-35 SUMIT calls of the 400/month budget; every real charge is the test organization's 39 NIS.
**Step 4b - the integrated notice flow check (separate approval, ONE message):** on Preview with the test business, with `EMAIL_NOTICES_ENABLED=true` set for that deployment only: a declined test charge -> the database queues the notice -> the endpoint's notice step delivers it with the real sender to ONE approved test address -> the outbox row is `sent`, the admin screen shows it, a second call sends nothing. The message is shown to the owner first (recipient, sender, text). Only after it passes may the switch stay on for the pilot business.
**Step 5 - connect the scheduler** (per Q1) with `BILLING_RUNNER_ENABLED` and a long `BILLING_RUNNER_SECRET` set in Preview only; run for a few days on the test business only.
**Step 6 - production readiness (separate approval):** the Resend module (notices actually delivered, then set `customer_failure_notices_ready`), the production SUMIT organization, the UPAY terminal and the CVV-exemption answer, the organization details; then the first real charge approved by name, then a pilot cohort.
