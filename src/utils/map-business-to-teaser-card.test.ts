import { describe, expect, it } from "vitest";
import { mapBusinessToTeaserCard } from "./map-business-to-teaser-card";
import { createWhatsappLink } from "./create-whatsapp-link";
import type { BusinessRegistrationRow } from "@/types/business-registration";

function makeRow(overrides: Partial<BusinessRegistrationRow> = {}): BusinessRegistrationRow {
  return {
    id: "11111111-1111-1111-1111-111111111111",
    slug: "studio-noa",
    business_name: "סטודיו נועה",
    category_id: "beauty",
    description: "טיפולי פנים",
    short_description: "תיאור קצר",
    contact_name: "נועה",
    phone: "+972500000101",
    whatsapp_phone: "+972500000101",
    email: "noa@example.com",
    website_url: "https://example.com",
    address: "רחוב הדקל 4",
    service_area: "נווה שמיר",
    status: "approved",
    featured: true,
    verified: false,
    created_at: "2026-06-01T00:00:00.000Z",
    reviewed_at: "2026-06-02T00:00:00.000Z",
    rejection_reason: null,
    owner_id: null,
    plan_tier: "free",
    active_plan_id: "basic",
    category_ids: null,
    business_type: null,
    public_phone: null,
    public_whatsapp: null,
    public_email: null,
    address_type: null,
    cover_image: null,
    gallery: null,
    services: null,
    testimonials: null,
    owner_photo: null,
    opening_hours: null,
    social_links: null,
    promotion: null,
    trial_status: "not-started",
    publication_consent: false,
    terms_accepted: false,
    trial_consent: false,
    dashboard_access_consent: false,
    management_token_hash: null,
    management_token_created_at: null,
    management_token_last_used_at: null,
    last_self_edit_at: null,
    selected_billing_interval: "monthly",
    offer_code: "launch_standard",
    privacy_consent: false,
    privacy_consent_at: null,
    privacy_policy_version: null,
    billing_test_enabled: false,
    ...overrides,
  };
}

describe("mapBusinessToTeaserCard", () => {
  it("maps core fields directly", () => {
    const card = mapBusinessToTeaserCard(makeRow({ public_phone: "+972500000101" }), true);
    expect(card.name).toBe("סטודיו נועה");
    expect(card.slug).toBe("studio-noa");
    expect(card.phone).toBe("tel:+972500000101");
  });

  it("sets cardUrl only when canOpenProfile is true", () => {
    expect(mapBusinessToTeaserCard(makeRow(), true).cardUrl).toBe("/businesses/studio-noa");
    expect(mapBusinessToTeaserCard(makeRow(), false).cardUrl).toBe("");
  });

  // "אין להציג כפתור WhatsApp כלל" for basic (same rule as the archive's own BusinessCard.tsx,
  // a deliberate Plus-upgrade incentive, not an oversight) — canOpenProfile is the same signal
  // used there (only ever true for Plus/Premium), so a basic-tier featured business gets a phone
  // number on its homepage card but never a WhatsApp button, even when it has a number on file.
  it("omits whatsappUrl for a basic-tier business even when it has a whatsapp number", () => {
    const card = mapBusinessToTeaserCard(makeRow({ public_phone: "+972500000101", public_whatsapp: "+972500000101" }), false);
    expect(card.whatsappUrl).toBe("");
    expect(card.phone).toBe("tel:+972500000101");
  });

  it("includes whatsappUrl for a plus/premium business (canOpenProfile true)", () => {
    const card = mapBusinessToTeaserCard(makeRow({ public_whatsapp: "+972500000101" }), true);
    expect(card.whatsappUrl).toContain("https://wa.me/972500000101");
  });

  it("normalizes a local 05X number to the international wa.me form (0545218644 -> 972545218644)", () => {
    const card = mapBusinessToTeaserCard(makeRow({ public_whatsapp: "0545218644" }), true);
    expect(card.whatsappUrl).toBe("https://wa.me/972545218644");
  });

  it("leaves the pre-filled message to the card, so rendering it yields exactly one text= parameter", () => {
    const card = mapBusinessToTeaserCard(makeRow({ public_whatsapp: "0545218644" }), true);
    expect(card.whatsappUrl).not.toContain("text=");
    const rendered = createWhatsappLink(card.whatsappUrl);
    expect(rendered.startsWith("https://wa.me/972545218644?text=")).toBe(true);
    expect(rendered.match(/text=/g)).toHaveLength(1);
  });

  it("never falls back to the internal contact person's phone / whatsapp — only the public_* fields are used", () => {
    const card = mapBusinessToTeaserCard({ ...makeRow(), public_phone: null, public_whatsapp: null, phone: "+972509999999", whatsapp_phone: "+972509999999" } as never, true);
    expect(card.phone).toBe("");
    expect(card.whatsappUrl).toBe("");
  });
});
