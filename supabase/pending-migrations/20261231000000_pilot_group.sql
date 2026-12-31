-- Pilot group (2026-12-31): the admin marks a business with a checkbox and it gets 60 days free instead of 14.  *** NOT APPLIED ***
--
-- Apply AFTER 20261202000000_trial_lifecycle.sql and BEFORE deploying the code that calls set_business_pilot.
--   1. the offer freeze lets set_business_pilot (and only it) move offer_code on a business that already has a subscription
--   2. set_business_pilot(id, pilot): moves a running (or just ended) free trial to 60 days, or back to 14
--   3. run_trial_lifecycle: the payment-link step is 4 days before the END of the trial (day 10 of 14, day 56 of 60)
--   4. the admin notification of a new registration no longer says "waiting for approval" (registrations publish right away)

create or replace function public.prevent_offer_change_after_subscription()
returns trigger
language plpgsql
set search_path to 'public'
as $function$
begin
  if new.offer_code is distinct from old.offer_code
     and coalesce(current_setting('app.pilot_change', true), '') <> 'on'
     and exists (select 1 from public.business_subscriptions s where s.business_registration_id = old.id) then
    raise exception 'offer_code cannot be changed after a subscription exists for this business'
      using errcode = 'check_violation';
  end if;
  return new;
end;
$function$;

-- returns: 'saved' | 'reopened' | 'unchanged' | 'not-found' | 'paying' | 'too-late' | 'not-approved'
create function public.set_business_pilot(p_registration_id uuid, p_pilot boolean)
returns text
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_reg public.business_registrations;
  v_sub public.business_subscriptions;
  v_offer text := case when p_pilot then 'pilot_2026' else 'launch_standard' end;
  v_days integer := case when p_pilot then 60 else 14 end;
  v_end timestamptz;
  v_result text := 'saved';
begin
  if p_registration_id is null or p_pilot is null then raise exception 'invalid input' using errcode = '22023'; end if;
  -- the lifecycle row first, then the business: the same lock order as run_trial_lifecycle
  perform 1 from public.trial_lifecycle where business_registration_id = p_registration_id for update;
  select * into v_reg from public.business_registrations where id = p_registration_id for update;
  if not found then return 'not-found'; end if;
  if v_reg.offer_code is not distinct from v_offer then return 'unchanged'; end if;
  select * into v_sub from public.business_subscriptions where business_registration_id = p_registration_id for update;

  if not found then
    update public.business_registrations set offer_code = v_offer where id = p_registration_id;
    return 'saved';
  end if;

  if v_sub.status not in ('trialing', 'expired') or v_sub.provider_subscription_id is not null or v_sub.trial_started_at is null then
    return 'paying';
  end if;
  v_end := v_sub.trial_started_at + make_interval(days => v_days);

  if p_pilot then
    if v_end <= now() then return 'too-late'; end if;
    if v_sub.status = 'expired' then
      if v_reg.status <> 'approved' then return 'not-approved'; end if;
      update public.business_registrations set active_plan_id = v_sub.plan_id where id = p_registration_id;
      v_result := 'reopened';
    end if;
  else
    -- an ended trial stays ended; a running one never ends in the past (the hourly job closes it)
    if v_sub.status = 'expired' then v_end := v_sub.trial_ends_at; else v_end := greatest(v_end, now()); end if;
  end if;

  update public.business_subscriptions
     set status = case when p_pilot then 'trialing' else status end,
         trial_ends_at = v_end, trial_days = v_days, offer_code = v_offer,
         next_billing_at = case when next_billing_at is null then null else v_end end
   where id = v_sub.id;
  perform set_config('app.pilot_change', 'on', true);
  update public.business_registrations set offer_code = v_offer where id = p_registration_id;
  perform set_config('app.pilot_change', 'off', true);

  -- the trial got longer: the steps that belong to its end happen again, at the new dates. Unsent notices with old dates are dropped.
  if p_pilot and v_end - interval '4 days' > now() then
    update public.billing_notices set status = 'abandoned'
     where subscription_id = v_sub.id and status in ('pending', 'failed') and kind in ('trial_payment_link', 'trial_moved_to_free', 'trial_purge_warning', 'owner_trial_followup');
    update public.billing_notices set dedupe_key = dedupe_key || ':before-pilot:' || id
     where subscription_id = v_sub.id and kind in ('trial_payment_link', 'trial_moved_to_free', 'trial_purge_warning', 'owner_trial_followup');
    update public.trial_lifecycle
       set payment_link_at = null, owner_followup_at = null, moved_to_free_at = null, purge_warning_at = null, purge_due_at = null,
           followup_handled_at = null, followup_handled_by = null, followup_note = null
     where business_registration_id = p_registration_id;
  end if;

  return v_result;
end;
$function$;
revoke all on function public.set_business_pilot(uuid, boolean) from public, anon, authenticated;
grant execute on function public.set_business_pilot(uuid, boolean) to service_role;

create or replace function public.run_trial_lifecycle(p_now timestamptz default now())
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
    v_payment_link_at := r.trial_ends_at - interval '4 days';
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

create or replace function public.create_business_registration_notification()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $function$
begin
  if new.status = 'pending' then
    insert into public.admin_notifications (type, title, message, entity_type, entity_id, status, priority, action_url, metadata)
    values ('business-registration', 'עסק חדש נרשם', 'התקבלה הרשמה חדשה של ' || new.business_name, 'business-registration', new.id, 'open', 'normal',
            '/admin/businesses/' || new.id, jsonb_build_object('businessName', new.business_name, 'categoryId', new.category_id))
    on conflict (entity_type, entity_id) where (status = 'open') do nothing;
  end if;
  return new;
end;
$function$;
