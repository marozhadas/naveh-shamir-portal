-- Owner photo ("תמונת בעלת העסק"), shown next to the "אודות העסק" heading on the public business page.
-- NOT APPLIED. Applying it to the live database is a separate, explicit approval.
--
-- What it does:
--   1. business_registrations.owner_photo   jsonb {url, alt}, nullable. Null = the page shows no photo (exactly as before).
--   2. public_business_listings             the same view, with owner_photo appended as the LAST column (CREATE OR REPLACE can only add
--                                           columns at the end). The view's options (security_invoker=false) and grants are kept as they are.
-- Nothing is read or changed in existing rows; the column starts null for everyone.

begin;

alter table public.business_registrations
  add column if not exists owner_photo jsonb;

alter table public.business_registrations
  drop constraint if exists business_registrations_owner_photo_shape;
alter table public.business_registrations
  add constraint business_registrations_owner_photo_shape
  check (owner_photo is null or (jsonb_typeof(owner_photo) = 'object' and jsonb_typeof(owner_photo->'url') = 'string' and length(owner_photo->>'url') > 0));

create or replace view public.public_business_listings as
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
    status,
    owner_photo
   from public.business_registrations r
  where status = 'approved'::text;

commit;
