# SUMIT Stage 2C - automatic billing: PLAN (nothing here is implemented)

Status: proposal for the owner's review. No code, migration, push, deploy, data change or payment call comes with this document.
Scope: the portal owns the billing schedule (Model B): SUMIT stores the card, charges it and issues the documents. First charge at the end of the trial, recurring charges, no double charging, uncertain results, cancel / failure / grace, documents and VAT, a kill switch, the DB changes and the SUMIT Test plan.

## 0. Ground rules that already hold (do not weaken)

- No automatic retry of an uncertain result, ever (timeouts, network errors, 5xx, TechnicalError, unreadable or inconsistent replies). `src/lib/sumit/no-retry.test.ts` proves one request per call.
- **Idempotency:** SUMIT support did NOT confirm that `payments/charge` has any idempotency mechanism (they linked an article about payment pages, which is not evidence for this endpoint). We therefore have NO verified provider-side mechanism and must build our own protection; nothing in this plan assumes SUMIT will refuse a duplicate.
- `BusinessError` is not proven to mean "nothing was charged" (one observation: missing organization details). `ValidPayment=false` is `unconfirmed`. A read-back is never `succeeded`. A VAT-not-included charge is never `succeeded`.
- No production charge without a separate, explicit approval; no change to Vercel / production ENV or to the production database without approval; SUMIT_ENVIRONMENT / test-organization guards stay.
- **Pricing decisions (owner, final):** Plus 39 NIS / month or 390 NIS / year; Premium 49 / month or 490 / year; every amount is the FINAL price and INCLUDES VAT. The launch price is valid for ONE YEAR from each subscription's join date - it is NOT kept forever. The price after that first year is NOT defined yet: no price is invented, and no automatic increase may run until the owner defines the new price and approves the transition (section 2.0).
- The document is a tax invoice / receipt (חשבונית מס/קבלה), sent to the customer by email (section 2.8).
- A charge's amount comes from the subscription's own snapshot (`price_amount_ils`, `price_version`, `is_launch_price`) ONLY while the launch year lasts; never from a "current price list" at charge time (section 2.0). The earlier idea of a permanent grandfathering is REPLACED by this rule.

## 1. Policy that ALREADY exists in code / documents (decided - reused, not re-opened)

| Topic | Existing decision | Where |
|---|---|---|
| Trial length | by offer on the business: `launch_standard` 30 days, `pilot_2026` 90, counted from the approval, snapshotted | `data/subscription-offers.ts`, `sumit-trial-activation.ts` |
| First charge | at the end of the trial (`next_billing_at = trial_ends_at`, a planned date only today) | `sumit-trial-activation.ts`, PayMe's `sub_start_date` |
| Prices | Plus 39 / 390, Premium 49 / 490 (monthly / yearly), final, VAT included (owner decision); launch version `launch-2026`; a snapshot (amount, version, launch flag) is written on the subscription row when it is created. The code has NO end date for the launch price and NO post-launch price version | `data/subscription-pricing.ts`, `createPriceSnapshot` |
| Launch-price duration | ONE year from the subscription's join date (owner decision) - NOT yet in code; today a snapshot never expires (code comments say it only avoids automatic overwrites and makes no price-lock promise) | to be built (2.0) |
| Document | tax invoice / receipt, emailed to the customer (owner decision); the charge request already sends `SendDocumentByEmail` as a parameter, always false in the lab | `client.ts` |
| Grace period | 7 days after a failed charge; the page stays live; recovered payment clears it; after grace the subscription becomes `past-due` (not published) | `domain/subscription-grace-period.ts`, `get-subscription-access.ts`, DB `expire_ended_grace_periods()` |
| Status vocabulary | trialing, active, grace-period, past-due, canceled, expired, paused | DB check constraint |
| Cancel | access continues through the period already paid for (trial: until the trial end); nothing deleted | `decideSubscriptionTransition`, `cancelOwnedPayMeSubscription` (PayMe-only today) |
| Revenue rows | `billing_transactions` kinds charge / renewal / failed / refund; unique on (provider, provider_payment_id) already exists | DB |
| Events | `payment_failed`, `payment_recovered`, `subscription_activated`, `grace_period_ended`, `subscription_canceled` | DB check on `business_events_log` |
| Amount cap | `MAX_CHARGE_AGOROT` = 2000 NIS per charge | `sumit-payment-provider.ts` |
| Dry run | `SUMIT_DRY_RUN` default ON = authorise-only + draft document; never `succeeded` | `lib/sumit/config.ts` |
| Trial end today | the hourly job `expire_due_trials` ends a SUMIT trial (no provider id) at `trial_ends_at` with no grace window | DB function |

## 2. Design

### 2.0 Pricing: the launch year, "join", and the price after it

**Which event in the code is "join" (הצטרפות)?** Three moments exist and only one is a subscription event:
- registration submitted (`business_registrations.created_at`) - a registration can wait for approval for days or weeks (and an abandoned one never becomes a subscription), so it is NOT the join date;
- card saved (`payment_method_added`) - still no subscription;
- **subscription created = trial started = `business_subscriptions.trial_started_at`** - written in the same instant by the admin's approval (`activateSumitTrialOnApproval`, and PayMe's equivalent) or, for a card-less trial, by the owner starting it. This is also the moment the price snapshot is assigned today (`createPriceSnapshot`; the owner's page already says the price is assigned "with the start of the trial"). **Recommendation: join = `trial_started_at`.** It is a single, immutable instant per subscription (the business can be rejected / re-approved without moving it, because the row is unique per business).

**How the launch year fits the trial and the tracks** (join = D0; launch price valid until `launch_price_ends_at` = D0 + 1 calendar year, Israel time):

| Case | Trial | First charge | What the launch price covers | After the launch year |
|---|---|---|---|---|
| Plus / Premium monthly, standard offer | 30 days (D0-D30), free | D30 | every monthly charge due before D365 (about 11-12 charges, depending on the calendar) | the first charge due on/after D365 needs a defined price |
| same, pilot offer | 90 days, free | D90 | about 9-10 charges (the longer free trial uses part of the launch year) | same |
| yearly, standard | 30 days | D30: 390 / 490 for D30-D395 | the whole first paid year (a period is charged in full at the price valid when it STARTS; no proration) | the yearly renewal due at about D395 needs a defined price |
| yearly, pilot | 90 days | D90: covers D90-D455 | the whole first paid year | the renewal at about D455 needs a defined price |

Rule: **the price of a period is the one valid on the day the period starts** (the due date of that charge); it is never re-priced in the middle of a paid period. A period that starts before `launch_price_ends_at` is charged at the launch snapshot in full, even if it ends after it.

**Open question, stated plainly:** with join = trial start, a pilot business (90 free days) gets fewer paid months at the launch price than a standard one, and the trial eats part of every business's year. The alternative reading (launch year counted from the FIRST CHARGE, so every subscriber gets twelve paid months at the launch price) is not what was literally decided ("one year from the join date"). Decision A below asks which one is intended.

**The price after the launch year is undefined, so it must not be invented or applied automatically:**
- `launch_price_ends_at` is written ONCE when the subscription row is created (a new column; existing rows are back-filled to `trial_started_at` + 1 year) and never moves.
- There is no "successor" price version in the code and none is added now. A charge due on/after `launch_price_ends_at` is NOT charged at the old price (that would silently extend the promotion) and NOT charged at any new price (none exists): the claim function skips it, it appears in the admin attention queue as **"price after the launch year not defined"**, and the subscription is NOT put into grace / past-due (it is not the customer's failure). Access during that hold is a decision below.
- A price change happens only through an explicit, audited transition approved by the owner: a table of price versions with an effective date, and an admin action "apply the new price to subscription X / to all subscriptions whose launch year ended", which writes the new snapshot (`price_amount_ils`, `price_version`, `is_launch_price = false`) and an audit row (old price, new price, who, when). Nothing applies it automatically, on a date or otherwise.
- Customers must be told before a higher price is charged (channel and notice period are decisions for when the new price is defined; the launch-year hold keeps that safe in the meantime).
- Copy that must change before any billing goes live (not changed now): the owner's subscription page ("the price will not change automatically if launch prices are updated"), the card step text ("... launch price ..."), the plans / registration price labels and the terms of use - they must say that the launch price is valid for one year from joining, with the date shown per subscription, and that the price afterwards will be announced.

### 2.1 Data model (one migration, to be approved separately)
1. `billing_settings` (single row): `automatic_billing_enabled boolean not null default false`, `max_charges_per_run int`, `max_amount_agorot int`, `pilot_only boolean default true`. This is the DB-level kill switch: the claim function (2.2) returns nothing while it is false.
2. `billing_charge_attempts` - the ledger written BEFORE any request to SUMIT: `id`, `subscription_id` (FK), `business_registration_id`, `provider`, `cycle_key` (`first` or the period start date), `attempt_no`, `kind` (charge / renewal), `amount_agorot`, `status` (`claimed`, `succeeded`, `failed`, `uncertain`, `abandoned`), `mode` (capture / authorise-only), `claimed_at`, `finished_at`, `run_id`, `provider_payment_id`, `provider_document_id`, `provider_status` (short, redacted), `error` (short). Constraints: `UNIQUE (subscription_id, cycle_key, attempt_no)` and a PARTIAL UNIQUE index `(subscription_id) WHERE status IN ('claimed','uncertain')` - a subscription can never have two open attempts, and an uncertain one blocks every further attempt until a person resolves it.
3. `billing_transactions`: add `attempt_id`, `provider_document_id`, `provider_document_number` (the id from `Data.DocumentID`; NOT the download link, which is a bearer link and is never stored).
4. `business_subscriptions`: the money columns that exist are enough for charging (`next_billing_at`, `current_period_*`, `payment_failed_at`, `grace_period_ends_at`, `last_payment_*`, `payment_failure_reason`). New: `launch_price_ends_at timestamptz` (written once at creation = `trial_started_at` + 1 calendar year, Israel time; back-filled for existing launch-price rows; never updated by billing). Possibly a `billing_attention` flag / queue view for "needs a person" (uncertain, mismatched, blocked, price undefined).
4b. `price_versions` (id, effective_from, amounts per plan / interval, `is_launch_price`) and `subscription_price_changes` (subscription, old / new snapshot, approved by, at) - the audited transition of 2.0. The `launch-2026` version stays; NO post-launch version row is created until the owner defines it.
5. `expire_due_trials()`: a SUMIT trial must not be expired while automatic billing is enabled and a first charge is due or in progress (a short sync window like the 3 days PayMe has). While billing is disabled it behaves exactly as today (the trial just ends, nobody is charged).
6. The pending migration "drop `billing_payment_methods.provider` default" is applied together with / before this.
7. Event-type check on `business_events_log`: add e.g. `payment_uncertain` only if we want it in that log (otherwise use `billing_events`).

### 2.2 Claiming due work - no double charge, also under parallel runs
- A SECURITY DEFINER function `claim_due_charges(run_id, limit)` runs in ONE statement: `SELECT ... FOR UPDATE SKIP LOCKED` over due subscriptions (provider = sumit, status trialing with `trial_ends_at <= now` or active with `next_billing_at <= now`, not canceled / `cancel_at_period_end`, a card present, no open attempt, a price snapshot present AND the due date earlier than `launch_price_ends_at` (a charge due on / after it is skipped and queued as "price not defined", see 2.0), billing enabled, pilot allow-list if `pilot_only`), and INSERTs the `claimed` attempt rows. Two parallel runs cannot claim the same subscription (row locks + the partial unique index), and a crashed run leaves a `claimed` row.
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
After a success, `next_billing_at` = the previous due date + one interval (monthly / yearly), anchored to the due date, not to the moment of payment (no drift) - this anchoring is the recommendation, still an open decision (B). The same claim / runner handles `renewal`. If the new `next_billing_at` falls on / after `launch_price_ends_at`, the subscription simply waits there (2.0); it is not charged until a price is defined and approved.

### 2.6 Failure and grace
A confirmed failed charge: `grace-period`, `payment_failed_at`, `grace_period_ends_at = +7 days`, page live, `last_payment_failed_at`, a `failed` transaction row, `payment_failed` event (existing logic mirrored from `decideSubscriptionTransition`). While in grace the owner must be able to replace the card - **there is no SUMIT card-replacement flow for an existing subscription yet** (only the registration step exists), so it is a build item of 2C-4 (the lab already showed that a new card becomes the active one and the payment-method id changes); a successful charge after that clears grace (`payment_recovered`). At the end of grace the existing job makes it `past-due` (page hidden, content kept). Scheduled retries inside grace only per open decision C.

### 2.7 Cancel
Owner cancel for a SUMIT subscription is LOCAL (no provider call): trialing -> access until the trial end; active -> `cancel_at_period_end`, access until the paid period ends; the runner never claims a canceled / `cancel_at_period_end` subscription. A cancel that arrives while an attempt is `claimed` / `uncertain` does not cancel the attempt; its outcome is recorded and nothing further is charged. Admin rejection already ends an unbilled trial locally; for a BILLED SUMIT subscription it refuses and sends it to manual handling (kept).

### 2.8 Documents and VAT
**Decided:** every amount is final and includes VAT, so every charge is sent with `VATIncluded = true` (a price of 39 / 390 / 49 / 490 is exactly what the customer pays); the document is a tax invoice / receipt (חשבונית מס/קבלה), emailed to the customer. Observed in the SUMIT test organization: 39 NIS total = 33.05 + 5.95 VAT (18%), a tax invoice / receipt. **How the email is sent:** the charge request's `SendDocumentByEmail = true` makes SUMIT itself email the document to the email address on the SUMIT customer - it does not depend on our own email provider (Resend is chosen but NOT connected, and is needed only for OUR notifications, e.g. failure notices). To prove in the lab before billing: that the SUMIT customer has the owner's email (the registration passes the payer email; a later change of the owner's email must be pushed to the SUMIT customer), that the document is really emailed from the test organization (or how to verify delivery), the enum value for an EXPLICIT `DocumentType` = tax invoice / receipt (we should not rely on SUMIT's default), draft documents in dry run, and credit notes for refunds. The document id from `Data.DocumentID` is stored (`provider_document_id`); the download link is a bearer link and is never stored. No screen may say a document was "sent" unless SUMIT reported the payment as valid and requested the email; an email failure never changes the payment state.

### 2.9 Kill switch and rollout
Layers: environment guards (exist) -> `billing_settings.automatic_billing_enabled` (default false, checked inside the claim function) -> `pilot_only` allow-list (reuse `business_registrations.billing_test_enabled`) -> per-run and per-charge caps -> dry-run -> the scheduler itself (can be disabled in Vercel). Turning billing on in production is a separate approval per cohort.

## 3. Build order (each step separately approved; no step before the previous one is verified)
1. 2C-0: decision A (and the others as they come) + lab evidence (section 4) + the copy changes of 2.0 specified.
2. 2C-1: pure decision logic (including: which price applies to a due date, "price not defined" hold, the launch-year dates for each case of the 2.0 table) + attempt ledger types + unit tests (no DB change, no calls).
3. 2C-2: migration (settings, attempts, columns, `claim_due_charges`, `expire_due_trials` change) tested on a throwaway database BRANCH, because the project database is shared with the live site.
4. 2C-3: runner in dry-run / authorise-only only, with the admin attention queue.
5. 2C-4: reconciliation, cancel, grace flows, a card-replacement flow for the owner (new card via payments.js, same customer), owner / admin screens, and checking that the admin revenue views show SUMIT rows.
6. 2C-5: end-to-end on the SUMIT TEST organization (section 4).
7. 2C-6: production readiness (separate): production SUMIT organization, UPAY terminal and the CVV-exemption answer, organization details, the first real charge approved by name, cohort rollout.

## 4. Test plan against SUMIT Test (budget: about 100 operations / 400 API calls per month)
Lab first (`scripts/sumit-lab`, each step approved by name): a decline scenario (needs SUMIT's answer: which card / amount declines), `no-method` and `null-token` (what BusinessError looks like for non-decline errors), `VATIncluded = false` (informational only: we will never send it), `authorise-only` (draft document, what `get` / `list` show), explicit `DocumentType` = tax invoice / receipt, `SendDocumentByEmail = true` (does the test organization email the document, to the email on the customer?), a reconciliation read (`payments/list` window), and one refund / credit-note question to SUMIT.
Mocked / local: classification, anchoring, grace, cancel races, "claimed -> uncertain" sweep, and the no-retry proof extended to the runner.
On a throwaway DB branch: parallel claims (two concurrent runs -> one claim), crash after claim, kill switch off -> nothing claimed, the partial unique index.
Preview end-to-end (Test organization, one dedicated test business, billing enabled for that one business only): set a due date in the past by guarded SQL; run once (one charge, one transaction, `active`); run again and run two at once (no second charge); cancel; failure path using a removed card (BusinessError) and the grace period; the uncertain path by injecting a fake provider in a unit / branch test (a real timeout cannot be forced). Roughly 15-25 SUMIT calls in total - well inside the budget - and every real charge is the test organization's 39 NIS.

## 5. Decisions - what is settled and what is still open

**Settled (owner):** the four prices, final and VAT-included; the launch price lasts one year from each subscription's join date, not forever; the price after the first year is not defined and nothing may raise it automatically; the document is a tax invoice / receipt emailed to the customer. (Everything else in section 1 is existing code behaviour; the recommendations in sections 2.5-2.9 are NOT approved decisions.)

**Still open - only these are needed to start:**
- **A. What "join" means (needed before 2C-1):** confirm join = `trial_started_at` (the approval that creates the subscription, trial included in the year; a pilot business then gets about 9-10 paid months at the launch price) - recommended, it is the literal reading - or the launch year counted from the first charge (every subscriber gets 12 paid months at the launch price).
- **B. Renewal dates:** anchored to the due date (recommended, no drift) or to the payment date (PayMe's behaviour).
- **C. Retries after a CONFIRMED failed charge:** none (the owner fixes the card within the 7 grace days; recommended at first) or scheduled retries (e.g. day 1 / 3 / 5).
- **D. After the grace period (`past-due`):** stop charging until the owner replaces the card, then charge at once (recommended)?
- **E. Cancel and the card at SUMIT:** cancel = access until the end of the paid period, no automatic refund; is the saved card deleted at SUMIT on cancel / rejection (recommended, as a separate approved step) or kept?
- **F. Access while a charge waits for an undefined price (after the launch year):** keep the page live with no charge and an admin alert (recommended, until the price is defined), or limit access after some days?
- **G. Rollout:** a pilot cohort first (`billing_test_enabled` allow-list), your approval before each new cohort, every first production charge approved by name?
- **H. Failure visibility:** until our own email provider is connected, a failed / uncertain charge is visible only in the admin attention queue and as a banner in the owner's dashboard - acceptable?

**Not needed now, needed before the first price transition:** the post-launch prices themselves, the notice period and the channel for telling subscribers, and the wording in the terms of use.
