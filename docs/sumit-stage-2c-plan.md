# SUMIT Stage 2C - automatic billing: PLAN (nothing here is implemented)

Status: proposal for the owner's review. No code, migration, push, deploy, data change or payment call comes with this document.
Scope: the portal owns the billing schedule (Model B): SUMIT stores the card, charges it and issues the documents. First charge at the end of the trial, recurring charges, no double charging, uncertain results, cancel / failure / grace, documents and VAT, a kill switch, the DB changes and the SUMIT Test plan.

## 0. Ground rules that already hold (do not weaken)

- No automatic retry of an uncertain result, ever (timeouts, network errors, 5xx, TechnicalError, unreadable or inconsistent replies). `src/lib/sumit/no-retry.test.ts` proves one request per call.
- **Idempotency:** SUMIT support did NOT confirm that `payments/charge` has any idempotency mechanism (they linked an article about payment pages, which is not evidence for this endpoint). We therefore have NO verified provider-side mechanism and must build our own protection; nothing in this plan assumes SUMIT will refuse a duplicate.
- `BusinessError` is not proven to mean "nothing was charged" (one observation: missing organization details). `ValidPayment=false` is `unconfirmed`. A read-back is never `succeeded`. A VAT-not-included charge is never `succeeded`.
- No production charge without a separate, explicit approval; no change to Vercel / production ENV or to the production database without approval; SUMIT_ENVIRONMENT / test-organization guards stay.
- Prices come from the subscription's own snapshot (`price_amount_ils`, `price_version`, `is_launch_price`), never from the current price list (launch price + grandfathering, see the pricing decision).

## 1. Policy that ALREADY exists in code / documents (decided - reused, not re-opened)

| Topic | Existing decision | Where |
|---|---|---|
| Trial length | by offer on the business: `launch_standard` 30 days, `pilot_2026` 90, counted from the approval, snapshotted | `data/subscription-offers.ts`, `sumit-trial-activation.ts` |
| First charge | at the end of the trial (`next_billing_at = trial_ends_at`, a planned date only today) | `sumit-trial-activation.ts`, PayMe's `sub_start_date` |
| Prices | Plus 39 / 390, Premium 49 / 490 (monthly / yearly), launch price `launch-2026`, snapshot per subscription | `data/subscription-pricing.ts` |
| Grace period | 7 days after a failed charge; the page stays live; recovered payment clears it; after grace the subscription becomes `past-due` (not published) | `domain/subscription-grace-period.ts`, `get-subscription-access.ts`, DB `expire_ended_grace_periods()` |
| Status vocabulary | trialing, active, grace-period, past-due, canceled, expired, paused | DB check constraint |
| Cancel | access continues through the period already paid for (trial: until the trial end); nothing deleted | `decideSubscriptionTransition`, `cancelOwnedPayMeSubscription` (PayMe-only today) |
| Revenue rows | `billing_transactions` kinds charge / renewal / failed / refund; unique on (provider, provider_payment_id) already exists | DB |
| Events | `payment_failed`, `payment_recovered`, `subscription_activated`, `grace_period_ended`, `subscription_canceled` | DB check on `business_events_log` |
| Amount cap | `MAX_CHARGE_AGOROT` = 2000 NIS per charge | `sumit-payment-provider.ts` |
| Dry run | `SUMIT_DRY_RUN` default ON = authorise-only + draft document; never `succeeded` | `lib/sumit/config.ts` |
| Trial end today | the hourly job `expire_due_trials` ends a SUMIT trial (no provider id) at `trial_ends_at` with no grace window | DB function |

## 2. Design

### 2.1 Data model (one migration, to be approved separately)
1. `billing_settings` (single row): `automatic_billing_enabled boolean not null default false`, `max_charges_per_run int`, `max_amount_agorot int`, `pilot_only boolean default true`. This is the DB-level kill switch: the claim function (2.2) returns nothing while it is false.
2. `billing_charge_attempts` - the ledger written BEFORE any request to SUMIT: `id`, `subscription_id` (FK), `business_registration_id`, `provider`, `cycle_key` (`first` or the period start date), `attempt_no`, `kind` (charge / renewal), `amount_agorot`, `status` (`claimed`, `succeeded`, `failed`, `uncertain`, `abandoned`), `mode` (capture / authorise-only), `claimed_at`, `finished_at`, `run_id`, `provider_payment_id`, `provider_document_id`, `provider_status` (short, redacted), `error` (short). Constraints: `UNIQUE (subscription_id, cycle_key, attempt_no)` and a PARTIAL UNIQUE index `(subscription_id) WHERE status IN ('claimed','uncertain')` - a subscription can never have two open attempts, and an uncertain one blocks every further attempt until a person resolves it.
3. `billing_transactions`: add `attempt_id`, `provider_document_id`, `provider_document_number` (the id from `Data.DocumentID`; NOT the download link, which is a bearer link and is never stored).
4. `business_subscriptions`: no new money columns are needed (`next_billing_at`, `current_period_*`, `payment_failed_at`, `grace_period_ends_at`, `last_payment_*`, `payment_failure_reason` exist). Possibly a `billing_attention` flag / queue view for "needs a person" (uncertain, mismatched, blocked).
5. `expire_due_trials()`: a SUMIT trial must not be expired while automatic billing is enabled and a first charge is due or in progress (a short sync window like the 3 days PayMe has). While billing is disabled it behaves exactly as today (the trial just ends, nobody is charged).
6. The pending migration "drop `billing_payment_methods.provider` default" is applied together with / before this.
7. Event-type check on `business_events_log`: add e.g. `payment_uncertain` only if we want it in that log (otherwise use `billing_events`).

### 2.2 Claiming due work - no double charge, also under parallel runs
- A SECURITY DEFINER function `claim_due_charges(run_id, limit)` runs in ONE statement: `SELECT ... FOR UPDATE SKIP LOCKED` over due subscriptions (provider = sumit, status trialing with `trial_ends_at <= now` or active with `next_billing_at <= now`, not canceled / `cancel_at_period_end`, a card present, no open attempt, price snapshot present, billing enabled, pilot allow-list if `pilot_only`), and INSERTs the `claimed` attempt rows. Two parallel runs cannot claim the same subscription (row locks + the partial unique index), and a crashed run leaves a `claimed` row.
- **A claimed attempt is never silently re-run.** If a run dies after claiming, the row stays `claimed`; a sweep turns a stale `claimed` into `uncertain` (the request may have been sent), never back to "free". Only a person (after looking in SUMIT) can mark it `abandoned` (nothing was charged) to release the subscription.
- One cycle at a time: a subscription that is late is charged for ONE period, never for several at once. The amount is always the snapshot price x 100 agorot, `VATIncluded = true`.
- Our own correlation: the attempt id goes into the document description and `uniqueKey` so a payment found later can be matched to its attempt. This is OUR bookkeeping; it does not make SUMIT idempotent.

### 2.3 The charge runner (a server route called by a scheduler, secret-protected)
1. Check kill switch + environment guards; claim up to N attempts.
2. For each: re-read the subscription and card (read-only `getforcustomer`), then `provider.charge` - exactly ONE request, no retry, no timer.
3. Classify (pure function, unit-tested like `decideSubscriptionTransition`):
   - `succeeded` (capture mode, valid readable payment, agreeing customer, exact VAT-included amount): ONE database transaction records `billing_transactions` (unique on provider payment id), activates the subscription, sets `current_period_*` and the next `next_billing_at`, writes `subscription_activated` / `payment_recovered`, finishes the attempt.
   - `rejected` (BusinessError): treated as **failed-unverified** until the lab proves what BusinessError means (see 4): attempt `failed`, grace period opens (7 days), `payment_failure_reason` is a short reason, an admin attention item is raised, and NO automatic retry is scheduled until the owner decides the retry policy and the lab evidence exists.
   - anything uncertain (timeout, network, 5xx, TechnicalError, unreadable, mismatch, `ValidPayment=false`, VAT unproven): attempt `uncertain`, the subscription is left exactly as it was, an attention item is raised, no retry.
4. Dry-run / authorise-only runs write attempts with `mode = authorise-only` and NEVER move a subscription or record revenue.

### 2.4 Reconciliation (read-only; never charges)
`payments/list` + `payments/get` for the customer in a window around each `uncertain` attempt, matched on customer, amount, time and our correlation text. A match with a valid payment lets a person (or a rule the owner approves) record it as a late success through the same transaction as 2.3. No match is NOT proof that nothing was charged (the list's completeness is undocumented), so an `uncertain` attempt is released only by a person's decision after checking in SUMIT. A "needs attention" admin queue lists uncertain / mismatched / blocked items (`billing_events` already feeds the existing "דורש טיפול" view).

### 2.5 Recurring charges
After a success, `next_billing_at` = the previous due date + one interval (monthly / yearly), anchored to the due date, not to the moment of payment (no drift). (Open decision 3.) The same claim / runner handles `renewal`.

### 2.6 Failure and grace
A confirmed failed charge: `grace-period`, `payment_failed_at`, `grace_period_ends_at = +7 days`, page live, `last_payment_failed_at`, a `failed` transaction row, `payment_failed` event (existing logic mirrored from `decideSubscriptionTransition`). While in grace the owner must be able to replace the card - **there is no SUMIT card-replacement flow for an existing subscription yet** (only the registration step exists), so it is a build item of 2C-4 (the lab already showed that a new card becomes the active one and the payment-method id changes); a successful charge after that clears grace (`payment_recovered`). At the end of grace the existing job makes it `past-due` (page hidden, content kept). Scheduled retries inside grace only per decision 2.

### 2.7 Cancel
Owner cancel for a SUMIT subscription is LOCAL (no provider call): trialing -> access until the trial end; active -> `cancel_at_period_end`, access until the paid period ends; the runner never claims a canceled / `cancel_at_period_end` subscription. A cancel that arrives while an attempt is `claimed` / `uncertain` does not cancel the attempt; its outcome is recorded and nothing further is charged. Admin rejection already ends an unbilled trial locally; for a BILLED SUMIT subscription it refuses and sends it to manual handling (kept).

### 2.8 Documents and VAT
`VATIncluded = true`; observed in the test organization: 39 NIS total, 33.05 + 5.95 VAT, a tax invoice / receipt. Not yet proven: that this is the default in production, an explicit `DocumentType`, `SendDocumentByEmail` (needs an email on the SUMIT customer), draft documents in dry run, credit notes for refunds. The document id from `Data.DocumentID` is stored; the download link is not. Email delivery of receipts depends on the email provider (Resend is chosen but NOT connected): nothing may claim "sent" until it is.

### 2.9 Kill switch and rollout
Layers: environment guards (exist) -> `billing_settings.automatic_billing_enabled` (default false, checked inside the claim function) -> `pilot_only` allow-list (reuse `business_registrations.billing_test_enabled`) -> per-run and per-charge caps -> dry-run -> the scheduler itself (can be disabled in Vercel). Turning billing on in production is a separate approval per cohort.

## 3. Build order (each step separately approved; no step before the previous one is verified)
1. 2C-0: decisions below + lab evidence (section 4).
2. 2C-1: pure decision logic + attempt ledger types + unit tests (no DB change, no calls).
3. 2C-2: migration (settings, attempts, columns, `claim_due_charges`, `expire_due_trials` change) tested on a throwaway database BRANCH, because the project database is shared with the live site.
4. 2C-3: runner in dry-run / authorise-only only, with the admin attention queue.
5. 2C-4: reconciliation, cancel, grace flows, a card-replacement flow for the owner (new card via payments.js, same customer), owner / admin screens, and checking that the admin revenue views show SUMIT rows.
6. 2C-5: end-to-end on the SUMIT TEST organization (section 4).
7. 2C-6: production readiness (separate): production SUMIT organization, UPAY terminal and the CVV-exemption answer, organization details, the first real charge approved by name, cohort rollout.

## 4. Test plan against SUMIT Test (budget: about 100 operations / 400 API calls per month)
Lab first (`scripts/sumit-lab`, each step approved by name): a decline scenario (needs SUMIT's answer: which card / amount declines), `no-method` and `null-token` (what BusinessError looks like for non-decline errors), `VATIncluded = false`, `authorise-only` (draft document, what `get` / `list` show), explicit `DocumentType`, `SendDocumentByEmail`, a reconciliation read (`payments/list` window), and one refund / credit-note question to SUMIT.
Mocked / local: classification, anchoring, grace, cancel races, "claimed -> uncertain" sweep, and the no-retry proof extended to the runner.
On a throwaway DB branch: parallel claims (two concurrent runs -> one claim), crash after claim, kill switch off -> nothing claimed, the partial unique index.
Preview end-to-end (Test organization, one dedicated test business, billing enabled for that one business only): set a due date in the past by guarded SQL; run once (one charge, one transaction, `active`); run again and run two at once (no second charge); cancel; failure path using a removed card (BusinessError) and the grace period; the uncertain path by injecting a fake provider in a unit / branch test (a real timeout cannot be forced). Roughly 15-25 SUMIT calls in total - well inside the budget - and every real charge is the test organization's 39 NIS.

## 5. Decisions needed from the owner (only these)
1. **VAT and documents:** the 39 / 49 NIS are the final price paid including VAT (as observed with `VATIncluded = true`)? Which document does the portal's business issue (tax invoice / receipt vs receipt), and should the customer be emailed it (needs the email provider)?
2. **Retries after a confirmed failed charge:** none (the owner must fix the card within the 7 days) or scheduled retries (e.g. day 1 / 3 / 5)? Recommendation: none at first.
3. **Renewal dates:** anchored to the due date (no drift) or to the payment date (PayMe's behaviour)? Recommendation: anchored.
4. **After the grace period ends (`past-due`):** stop charging until the owner replaces the card (then charge immediately)? Recommendation: yes.
5. **Cancel and card:** cancel = access to the end of the paid period, no automatic refund; is the saved card at SUMIT deleted on cancel / rejection, or kept? Recommendation: delete on a rejection or on a cancel once access ends, as a separate approved step.
6. **Rollout:** first a pilot cohort (the `billing_test_enabled` allow-list) with your approval before each new cohort, and every first production charge approved by name?
7. **Until email is connected,** failures are visible only in the admin attention queue and the owner's dashboard banner - acceptable?
