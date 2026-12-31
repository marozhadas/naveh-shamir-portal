-- Undo 20261231000000_pilot_group.sql. Trials already extended keep their dates.
drop function if exists public.set_business_pilot(uuid, boolean);

create or replace function public.prevent_offer_change_after_subscription()
returns trigger
language plpgsql
set search_path to 'public'
as $function$
begin
  if new.offer_code is distinct from old.offer_code
     and exists (select 1 from public.business_subscriptions s where s.business_registration_id = old.id) then
    raise exception 'offer_code cannot be changed after a subscription exists for this business'
      using errcode = 'check_violation';
  end if;
  return new;
end;
$function$;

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

create or replace function public.create_business_registration_notification()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $function$
begin
  if new.status = 'pending' then
    insert into public.admin_notifications (type, title, message, entity_type, entity_id, status, priority, action_url, metadata)
    values ('business-registration', 'עסק חדש ממתין לאישור', 'התקבלה הרשמה חדשה של ' || new.business_name, 'business-registration', new.id, 'open', 'normal',
            '/admin/businesses/' || new.id, jsonb_build_object('businessName', new.business_name, 'categoryId', new.category_id))
    on conflict (entity_type, entity_id) where (status = 'open') do nothing;
  end if;
  return new;
end;
$function$;
