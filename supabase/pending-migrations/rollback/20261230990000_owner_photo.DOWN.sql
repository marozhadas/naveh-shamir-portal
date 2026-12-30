-- Rolls back 20261230000000_owner_photo.sql. Deletes the owner photos' references (the files in Storage are not touched).
begin;

-- CREATE OR REPLACE cannot remove a column from a view, so the view is dropped and created again with its original option and grants.
drop view if exists public.public_business_listings;

create view public.public_business_listings with (security_invoker = false) as
 select id,
    slug,
    business_name,
    category_id,
    category_ids,
    business_type,
    description,
    short_description,
    website_url,
    address,
    service_area,
    address_type,
    featured,
    verified,
    created_at,
    reviewed_at,
    case active_plan_id when 'basic'::text then 'free'::text else active_plan_id end as plan_tier,
    active_plan_id,
    coalesce(public_phone, case when plan_tier = 'free'::text then phone else null::text end) as public_phone,
    public_whatsapp,
    public_email,
    cover_image,
    gallery,
    services,
    opening_hours,
    social_links,
    promotion,
    testimonials,
    status
   from public.business_registrations r
  where status = 'approved'::text;

grant select on public.public_business_listings to anon, authenticated;
grant all on public.public_business_listings to service_role;

alter table public.business_registrations drop constraint if exists business_registrations_owner_photo_shape;
alter table public.business_registrations drop column if exists owner_photo;

commit;
