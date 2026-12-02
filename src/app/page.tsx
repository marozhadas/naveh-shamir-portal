import type { Metadata } from "next";
import { BASE_OPEN_GRAPH, SITE_DESCRIPTION, SITE_TITLE } from "@/lib/seo/site-metadata";
import { createSiteJsonLd, serializeJsonLd } from "@/lib/seo/json-ld";
import { ConnectedHeader } from "@/editor/connected/ConnectedHeader";
import { ConnectedFooter } from "@/editor/connected/ConnectedFooter";
import { ConnectedHero } from "@/editor/connected/ConnectedHero";
import { ConnectedMovableSections } from "@/editor/connected/ConnectedMovableSections";
import { EditableRegion } from "@/editor/components/EditableRegion/EditableRegion";
import { MarketplaceSection } from "@/components/home/MarketplaceSection/MarketplaceSection";
import { EssentialNumbersHomeSection } from "@/components/home/EssentialNumbersHomeSection/EssentialNumbersHomeSection";
import { WhatsAppGroupsHomeSection } from "@/components/home/WhatsAppGroupsHomeSection/WhatsAppGroupsHomeSection";
import { ContactCtaSection } from "@/components/home/ContactCtaSection/ContactCtaSection";
import { CommunityStatsBand, type CommunityStat } from "@/components/home/CommunityStatsBand/CommunityStatsBand";
import { countApprovedBusinesses } from "@/repositories/business-count-service";
import { listHeroGalleryImages } from "@/repositories/hero-gallery-service";
import { getPublishedEvents } from "@/repositories/community-events-service";
import { pickHomepageTeaserEvents } from "@/utils/map-community-events-to-teaser-cards";
import { getPublishedNews } from "@/repositories/community-news-service";
import { getFeaturedApprovedBusinesses } from "@/repositories/featured-businesses-service";
import { getActiveListings } from "@/repositories/marketplace-service";
import { getPublishedEssentialNumbers } from "@/repositories/essential-numbers-service";
import { sortEssentialNumbers } from "@/utils/essential-number-filters";
import { getPublishedWhatsAppGroups } from "@/repositories/whatsapp-groups-service";
import { sortWhatsAppGroups } from "@/utils/whatsapp-group-filters";
import { getListingAccessByBusinessId } from "@/domain/get-business-listing-access";
import { subscriptionRepository } from "@/repositories/mock-subscription-repository";
import { mapRegistrationToBusiness } from "@/utils/map-registration-to-business";
import { toBusinessId } from "@/utils/business-id";

export const metadata: Metadata = {
  alternates: { canonical: "/" },
  openGraph: { ...BASE_OPEN_GRAPH, title: SITE_TITLE, description: SITE_DESCRIPTION, url: "/" },
};

export const dynamic = "force-dynamic";

export default async function Home() {
  const [galleryImages, allPublishedEvents, communityNews, featuredRegistrations, marketplaceListings, publishedEssentialNumbers, publishedWhatsAppGroups, approvedBusinessCount] = await Promise.all([
    listHeroGalleryImages(),
    getPublishedEvents(),
    getPublishedNews(),
    getFeaturedApprovedBusinesses(),
    getActiveListings(),
    getPublishedEssentialNumbers(),
    getPublishedWhatsAppGroups(),
    countApprovedBusinesses(),
  ]);

  // Real counts only — the band drops any number that is 0 or unknown.
  const communityStats: CommunityStat[] = [
    { id: "businesses", value: approvedBusinessCount ?? 0, label: "עסקים בשכונה", href: "/businesses" },
    { id: "marketplace", value: marketplaceListings.length, label: "מודעות ביד שניה", href: "/marketplace" },
    { id: "whatsapp", value: publishedWhatsAppGroups.length, label: "קבוצות WhatsApp", href: "/essential-numbers#whatsapp-groups" },
    { id: "news", value: communityNews.length, label: "עדכונים מהשכונה", href: "/news" },
  ];

  const upcomingEvents = pickHomepageTeaserEvents(allPublishedEvents);

  // Each admin-featured business needs its own public-profile access (Plus/Premium tiers only) so
  // the card can decide whether its name links to a real profile page or just displays as text —
  // same logic already used for "related businesses" on the business profile page.
  const featuredAsBusinesses = featuredRegistrations.map(mapRegistrationToBusiness);
  const accessByBusinessId = await getListingAccessByBusinessId(featuredAsBusinesses, subscriptionRepository, new Date());
  const featuredBusinesses = featuredRegistrations.map((registration) => ({
    registration,
    // accessByBusinessId is keyed by the prefixed Business.id ("reg-<uuid>", see toBusinessId) —
    // registration.id is the raw Supabase row id, so it must go through the same prefixing before
    // the lookup, or every featured business silently falls back to "no access".
    canOpenProfile: accessByBusinessId[toBusinessId(registration.id)]?.canOpenProfile ?? false,
  }));

  const marketplaceTeaser = marketplaceListings.slice(0, 4);
  const essentialNumbersTeaser = sortEssentialNumbers(publishedEssentialNumbers).slice(0, 4);
  const whatsappGroupsTeaser = sortWhatsAppGroups(publishedWhatsAppGroups).slice(0, 4);

  return (
    <>
      <script
        type="application/ld+json"
        // JSON-LD structured data, not HTML — see serializeJsonLd for the </script>-breakout guard.
        dangerouslySetInnerHTML={{ __html: serializeJsonLd(createSiteJsonLd()) }}
      />
      <a href="#main-content" className="skip-link">
        דלגו לתוכן הראשי
      </a>
      <EditableRegion id="home.header" label="כותרת עליונה">
        <ConnectedHeader />
      </EditableRegion>
      <main id="main-content">
        <EditableRegion id="home.hero" label="אזור ראשי">
          <ConnectedHero galleryImages={galleryImages} />
        </EditableRegion>
        <ConnectedMovableSections upcomingEvents={upcomingEvents} communityNews={communityNews} featuredBusinesses={featuredBusinesses} />
        <CommunityStatsBand stats={communityStats} />
        <MarketplaceSection listings={marketplaceTeaser} />
        <EssentialNumbersHomeSection entries={essentialNumbersTeaser} />
        <WhatsAppGroupsHomeSection groups={whatsappGroupsTeaser} />
        <ContactCtaSection />
      </main>
      <EditableRegion id="home.footer" label="פוטר">
        <ConnectedFooter />
      </EditableRegion>
    </>
  );
}
