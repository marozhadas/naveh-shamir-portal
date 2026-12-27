-- Business model of 2026-12-02: the no-card free trial and what happens around it.  *** NOT APPLIED - prepared and tested on an isolated local database only. ***
--
-- Apply AFTER 20261028000000_billing_customer_flows.sql (it extends that file's billing_notices outbox).
-- Apply BEFORE deploying the application code that starts trials at registration (activateNoCardTrialAtRegistration writes a trial_lifecycle row;
-- without this table that write fails softly and the trial gets no emails and no purge).
--
-- The rules (owner decisions of 2026-12-02; the application has the same rules in src/domain/trial-lifecycle.ts and a database test runs both):
--   day 0                 welcome email to the customer
--   day 10                payment-link email to the customer + an email to the portal owner and a row in the admin "to contact" list
--                         (only while there is no saved card - an owner who already continued gets neither)
--   day 14                the EXISTING hourly job expire_due_trials() ends the card-less trial: status 'expired', active_plan_id 'basic'
--                         (only the card listing shows; the content is kept, hidden). This file does not change that job.
--                         -> "you moved to the free plan" email, with the link that restores everything
--   day 37 (44 - 7)       last warning: the hidden content will be deleted in 7 days
--   day 44 (14 + 30)      the hidden content is deleted PERMANENTLY (purge_trial_content) - only for a business that is still expired and basic
--
-- What it adds:
--   1. trial_lifecycle                one row per business on the no-card trial (written when the trial starts): which steps were done, and the
--                                     owner's "to contact" handling
--   2. billing_notices.kind           five more kinds (four to the customer, one to the portal owner); delivery is the existing outbox path,
--                                     so nothing is emailed while EMAIL_NOTICES_ENABLED is off, and the pilot switch still limits it to flagged businesses
--   3. run_trial_lifecycle(p_now)     the job: enqueues the due notices and performs the due purges, idempotently. NOT scheduled by this file -
--                                     scheduling it (pg_cron, hourly) is a separate, explicit approval.
--   4. mark_trial_followup_handled    the admin's "handled" mark on a "to contact" row
--   5. attach_card_to_trial           the "continue the subscription" page: after the card was saved at SUMIT (billing_payment_methods),
--                                     hands the trial to the billing runner - in the trial: first charge at its end; after the downgrade
--                                     (content still kept): the trial is reopened so the first charge is due at once, and the deletion date stays fixed
-- Access: only service_role (no anon / authenticated, no PUBLIC), like the other billing objects.

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 1. trial_lifecycle
-- ---------------------------------------------------------------------------------------------------------------------------------
create table public.trial_lifecycle (
  business_registration_id uuid primary key references public.business_registrations(id) on delete cascade,
  subscription_id uuid not null unique references public.business_subscriptions(id) on delete cascade,
  -- when each step was DONE (a notice enqueued / the purge performed). Whether an email was delivered is the outbox's status, not this.
  welcome_at timestamptz,
  payment_link_at timestamptz,
  owner_followup_at timestamptz,
  moved_to_free_at timestamptz,
  purge_warning_at timestamptz,
  content_purged_at timestamptz,
  -- the permanent deletion date, FIXED at the downgrade (trial end + 30 days): a later reopen moves trial_ends_at, never this
  purge_due_at timestamptz,
  -- what the purge removed from storage's point of view: the image URLs that are no longer referenced (the application deletes the files)
  purged_media jsonb,
  purged_media_deleted_at timestamptz,
  -- the admin "to contact" list
  followup_handled_at timestamptz,
  followup_handled_by uuid,
  followup_note text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint trial_lifecycle_handled_documented check (followup_handled_at is null or followup_handled_by is not null)
);
create index trial_lifecycle_open_followups_idx on public.trial_lifecycle (owner_followup_at) where owner_followup_at is not null and followup_handled_at is null;
alter table public.trial_lifecycle enable row level security;
revoke all on table public.trial_lifecycle from public, anon, authenticated;
create trigger trial_lifecycle_set_updated_at before update on public.trial_lifecycle for each row execute function public.set_updated_at();
comment on table public.trial_lifecycle is 'No-card free trial (business model 2026-12-02): which lifecycle steps were done for a business, and the admin "to contact" handling. A row exists only for trials started at registration; legacy trials are never touched.';

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 2. the outbox learns the trial notices
-- ---------------------------------------------------------------------------------------------------------------------------------
alter table public.billing_notices drop constraint billing_notices_kind;
alter table public.billing_notices add constraint billing_notices_kind check (kind in (
  'charge_failed', 'grace_ended', 'subscription_canceled',
  'trial_welcome', 'trial_payment_link', 'trial_moved_to_free', 'trial_purge_warning',
  -- to the PORTAL OWNER (the admin), not to the customer: the sender picks the recipient by kind
  'owner_trial_followup'
));

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 3. run_trial_lifecycle
-- ---------------------------------------------------------------------------------------------------------------------------------
-- One pass over every business that has a trial_lifecycle row. Each step is guarded by its own "done" column AND by the dedupe key of the
-- outbox, so a repeated or parallel run never enqueues a notice twice and never purges twice (the purge re-checks its conditions under a row lock).
-- p_now exists for tests; the scheduled call passes nothing.
create function public.run_trial_lifecycle(p_now timestamptz default now())
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  r record;
  v_payment_link_at timestamptz;
  v_purge_at timestamptz;
  v_purge_warning_at timestamptz;
  v_has_card boolean;
  v_counts jsonb := jsonb_build_object('welcome', 0, 'payment_link', 0, 'owner_followup', 0, 'moved_to_free', 0, 'purge_warning', 0, 'purged', 0);
  v_media jsonb;
begin
  for r in
    select l.business_registration_id, l.subscription_id, l.welcome_at, l.payment_link_at, l.owner_followup_at, l.moved_to_free_at,
           l.purge_warning_at, l.content_purged_at, l.purge_due_at,
           s.status, s.owner_id, s.trial_started_at, s.trial_ends_at, s.plan_id, s.billing_interval, s.price_amount_ils,
           b.active_plan_id, b.contact_name, b.phone, b.email
      from public.trial_lifecycle l
      join public.business_subscriptions s on s.id = l.subscription_id
      join public.business_registrations b on b.id = l.business_registration_id
     where l.content_purged_at is null
       and s.trial_started_at is not null and s.trial_ends_at is not null and s.trial_ends_at > s.trial_started_at
     for update of l skip locked
  loop
    v_payment_link_at := r.trial_started_at + interval '10 days';
    v_purge_at := coalesce(r.purge_due_at, r.trial_ends_at + interval '30 days');
    v_purge_warning_at := v_purge_at - interval '7 days';

    if r.status = 'trialing' then
      if p_now < r.trial_ends_at then
        if r.welcome_at is null then
          insert into public.billing_notices (kind, subscription_id, business_registration_id, owner_id, dedupe_key, payload)
          values ('trial_welcome', r.subscription_id, r.business_registration_id, r.owner_id, 'sub:' || r.subscription_id || ':welcome',
                  jsonb_build_object('trialEndsAt', r.trial_ends_at, 'paymentLinkAt', v_payment_link_at, 'planId', r.plan_id))
          on conflict (kind, dedupe_key) do nothing;
          update public.trial_lifecycle set welcome_at = p_now where business_registration_id = r.business_registration_id;
          v_counts := jsonb_set(v_counts, '{welcome}', to_jsonb((v_counts->>'welcome')::int + 1));
        end if;

        if p_now >= v_payment_link_at then
          select exists (select 1 from public.billing_payment_methods m where m.business_registration_id = r.business_registration_id) into v_has_card;
          if not v_has_card then
            if r.payment_link_at is null then
              insert into public.billing_notices (kind, subscription_id, business_registration_id, owner_id, dedupe_key, payload)
              values ('trial_payment_link', r.subscription_id, r.business_registration_id, r.owner_id, 'sub:' || r.subscription_id || ':payment-link',
                      jsonb_build_object('trialEndsAt', r.trial_ends_at, 'planId', r.plan_id, 'billingInterval', r.billing_interval, 'amountIls', r.price_amount_ils))
              on conflict (kind, dedupe_key) do nothing;
              update public.trial_lifecycle set payment_link_at = p_now where business_registration_id = r.business_registration_id;
              v_counts := jsonb_set(v_counts, '{payment_link}', to_jsonb((v_counts->>'payment_link')::int + 1));
            end if;
            if r.owner_followup_at is null then
              insert into public.billing_notices (kind, subscription_id, business_registration_id, owner_id, dedupe_key, payload)
              values ('owner_trial_followup', r.subscription_id, r.business_registration_id, r.owner_id, 'sub:' || r.subscription_id || ':owner-followup',
                      -- who to call: the contact details the business registered with (this notice goes to the PORTAL OWNER only)
                      jsonb_build_object('trialEndsAt', r.trial_ends_at, 'planId', r.plan_id, 'billingInterval', r.billing_interval, 'amountIls', r.price_amount_ils,
                                         'registrationId', r.business_registration_id, 'contactName', r.contact_name, 'phone', r.phone, 'email', r.email))
              on conflict (kind, dedupe_key) do nothing;
              update public.trial_lifecycle set owner_followup_at = p_now where business_registration_id = r.business_registration_id;
              v_counts := jsonb_set(v_counts, '{owner_followup}', to_jsonb((v_counts->>'owner_followup')::int + 1));
            end if;
          end if;
        end if;
      end if;
      continue;
    end if;

    -- after the trial: only a business the hourly job really downgraded (expired + basic) and that has not paid since
    if r.status <> 'expired' or r.active_plan_id <> 'basic' then continue; end if;

    if p_now < v_purge_at then
      if p_now >= r.trial_ends_at and r.moved_to_free_at is null then
        insert into public.billing_notices (kind, subscription_id, business_registration_id, owner_id, dedupe_key, payload)
        values ('trial_moved_to_free', r.subscription_id, r.business_registration_id, r.owner_id, 'sub:' || r.subscription_id || ':moved-to-free',
                jsonb_build_object('purgeAt', v_purge_at, 'planId', r.plan_id))
        on conflict (kind, dedupe_key) do nothing;
        update public.trial_lifecycle set moved_to_free_at = p_now, purge_due_at = coalesce(purge_due_at, v_purge_at) where business_registration_id = r.business_registration_id;
        v_counts := jsonb_set(v_counts, '{moved_to_free}', to_jsonb((v_counts->>'moved_to_free')::int + 1));
      end if;
      if p_now >= v_purge_warning_at and r.purge_warning_at is null then
        insert into public.billing_notices (kind, subscription_id, business_registration_id, owner_id, dedupe_key, payload)
        values ('trial_purge_warning', r.subscription_id, r.business_registration_id, r.owner_id, 'sub:' || r.subscription_id || ':purge-warning',
                jsonb_build_object('purgeAt', v_purge_at, 'planId', r.plan_id))
        on conflict (kind, dedupe_key) do nothing;
        update public.trial_lifecycle set purge_warning_at = p_now where business_registration_id = r.business_registration_id;
        v_counts := jsonb_set(v_counts, '{purge_warning}', to_jsonb((v_counts->>'purge_warning')::int + 1));
      end if;
      continue;
    end if;

    -- the permanent deletion: re-check under a lock on the business row that it is STILL expired and basic (a payment a moment ago wins)
    perform 1 from public.business_registrations b where b.id = r.business_registration_id and b.active_plan_id = 'basic' for update;
    if not found then continue; end if;
    perform 1 from public.business_subscriptions s where s.id = r.subscription_id and s.status = 'expired';
    if not found then continue; end if;

    select coalesce(jsonb_agg(u), '[]'::jsonb) into v_media from (
      select g->>'url' as u from public.business_registrations b, jsonb_array_elements(coalesce(b.gallery, '[]'::jsonb)) g
       where b.id = r.business_registration_id and g ? 'url'
      union all
      select t->>'imageUrl' from public.business_registrations b, jsonb_array_elements(coalesce(b.testimonials, '[]'::jsonb)) t
       where b.id = r.business_registration_id and t ? 'imageUrl'
    ) media;

    -- exactly the inner-page content (PURGED_CONTENT_FIELDS in src/domain/trial-lifecycle.ts). The card listing keeps its name, category,
    -- short description, phone and cover image. description is NOT NULL: it keeps the short description (or nothing).
    update public.business_registrations b
       set description = coalesce(b.short_description, ''), gallery = null, services = null, opening_hours = null, testimonials = null, promotion = null
     where b.id = r.business_registration_id;
    update public.trial_lifecycle set content_purged_at = p_now, purged_media = v_media where business_registration_id = r.business_registration_id;
    insert into public.business_events_log (business_registration_id, event_type, actor_id, metadata)
    values (r.business_registration_id, 'trial_expired', null, jsonb_build_object('contentPurged', true, 'purgeAt', v_purge_at, 'mediaCount', jsonb_array_length(v_media)));
    v_counts := jsonb_set(v_counts, '{purged}', to_jsonb((v_counts->>'purged')::int + 1));
  end loop;

  return v_counts;
end;
$function$;
revoke all on function public.run_trial_lifecycle(timestamptz) from public, anon, authenticated;
grant execute on function public.run_trial_lifecycle(timestamptz) to service_role;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 4. the admin's "handled" mark
-- ---------------------------------------------------------------------------------------------------------------------------------
create function public.mark_trial_followup_handled(p_registration_id uuid, p_admin_id uuid, p_note text default null)
returns boolean
language plpgsql
security definer
set search_path to 'public'
as $function$
begin
  if p_admin_id is null then raise exception 'admin id required' using errcode = '22023'; end if;
  update public.trial_lifecycle
     set followup_handled_at = now(), followup_handled_by = p_admin_id, followup_note = nullif(btrim(coalesce(p_note, '')), '')
   where business_registration_id = p_registration_id and owner_followup_at is not null and followup_handled_at is null;
  return found;
end;
$function$;
revoke all on function public.mark_trial_followup_handled(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.mark_trial_followup_handled(uuid, uuid, text) to service_role;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 5. attach_card_to_trial
-- ---------------------------------------------------------------------------------------------------------------------------------
-- Called by the application right after it saved the owner's card at SUMIT and recorded it in billing_payment_methods. It charges NOTHING
-- and calls nothing: it only hands the subscription to the billing runner (which charges only while automatic billing is on - see
-- billing_settings - and, under the pilot switch, only for businesses flagged for billing tests). Everything is re-checked under row locks:
--   'continued-in-trial'  still in the trial: payment_provider sumit, next_billing_at = the end of the trial (the first charge, day 14)
--   'reopened'            after the downgrade, content not yet deleted: status back to 'trialing' with trial_ends_at = next_billing_at = now,
--                         so cycle 0 is due at once; the deletion date is fixed first, so a failed charge never restarts the 30 days.
--                         Nothing is shown again until that charge succeeds (an ended trial is basic; the runner's success restores the plan).
--   anything else         a refusal reason; nothing changes
create function public.attach_card_to_trial(p_registration_id uuid, p_owner_id uuid)
returns text
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_reg public.business_registrations;
  v_sub public.business_subscriptions;
  v_life public.trial_lifecycle;
  v_purge_at timestamptz;
begin
  if p_registration_id is null or p_owner_id is null then return 'invalid-input'; end if;
  select * into v_reg from public.business_registrations where id = p_registration_id for update;
  if not found or v_reg.owner_id is distinct from p_owner_id then return 'not-owner'; end if;
  if v_reg.status <> 'approved' then return 'not-approved'; end if;
  select * into v_life from public.trial_lifecycle where business_registration_id = p_registration_id for update;
  if not found then return 'not-a-registration-trial'; end if;
  if v_life.content_purged_at is not null then return 'content-purged'; end if;
  select * into v_sub from public.business_subscriptions where id = v_life.subscription_id for update;
  if not found then return 'no-subscription'; end if;
  if v_sub.payment_provider is not null and v_sub.payment_provider <> 'sumit' then return 'other-provider'; end if;
  if not exists (
    select 1 from public.billing_payment_methods m
     where m.business_registration_id = p_registration_id and m.owner_id = p_owner_id and m.provider = 'sumit' and m.provider_customer_id ~ '^[0-9]{1,15}$'
  ) then return 'no-card'; end if;

  if v_sub.status = 'trialing' and v_sub.trial_ends_at > now() then
    update public.business_subscriptions set payment_provider = 'sumit', next_billing_at = v_sub.trial_ends_at where id = v_sub.id;
    insert into public.business_events_log (business_registration_id, event_type, actor_id, metadata)
    values (p_registration_id, 'payment_method_added', p_owner_id, jsonb_build_object('provider', 'sumit', 'stage', 'trial', 'firstChargeAt', v_sub.trial_ends_at));
    return 'continued-in-trial';
  end if;

  if v_sub.status = 'expired' and v_reg.active_plan_id = 'basic' then
    v_purge_at := coalesce(v_life.purge_due_at, v_sub.trial_ends_at + interval '30 days');
    if now() >= v_purge_at then return 'content-purged'; end if;
    update public.trial_lifecycle set purge_due_at = v_purge_at where business_registration_id = p_registration_id;
    update public.business_subscriptions set status = 'trialing', trial_ends_at = now(), next_billing_at = now(), payment_provider = 'sumit' where id = v_sub.id;
    insert into public.business_events_log (business_registration_id, event_type, actor_id, metadata)
    values (p_registration_id, 'payment_method_added', p_owner_id, jsonb_build_object('provider', 'sumit', 'stage', 'after-downgrade', 'reopened', true, 'purgeDueAt', v_purge_at));
    return 'reopened';
  end if;

  return 'not-eligible';
end;
$function$;
revoke all on function public.attach_card_to_trial(uuid, uuid) from public, anon, authenticated;
grant execute on function public.attach_card_to_trial(uuid, uuid) to service_role;
