import type { BillingEventRow, BillingPaymentMethodRow, BillingTransactionRow } from "@/types/billing";
import type { PublicBusinessRow } from "./public-columns";
import type { BusinessRegistrationRow } from "@/types/business-registration";
import type {
  AdminAuditLogRow,
  AdminNotificationPreferencesRow,
  AdminNotificationRow,
} from "@/types/admin-notification";
import type { BusinessSubscriptionRow } from "@/types/subscription";
import type { HeroGalleryImageRow } from "@/types/hero-gallery";
import type { SiteContentPageRow } from "@/types/site-content";
import type { AnalyticsEventRow } from "@/types/analytics";
import type { MarketplaceListingRow } from "@/types/marketplace";
import type { CommunityEventRow } from "@/types/community-event";
import type { EssentialNumberRow } from "@/types/essential-number";
import type { ContactMessageRow } from "@/types/contact-message";
import type { WhatsAppGroupRow } from "@/types/whatsapp-group";
import type { BusinessSlugRedirectRow } from "@/types/business-slug-redirect";
import type { CommunityNewsRow } from "@/types/community-news";
import type { ProfileRow } from "@/types/profile";
import type { BusinessReviewRow } from "@/types/business-review";

export type BusinessEventLogRow = {
  id: string;
  business_registration_id: string | null;
  event_type:
    | "ownership_claimed"
    | "trial_started"
    | "trial_expiring_soon"
    | "trial_expired"
    | "subscription_activated"
    | "payment_method_added"
    | "payment_failed"
    | "payment_recovered"
    | "grace_period_ended"
    | "subscription_canceled";
  actor_id: string | null;
  metadata: Record<string, unknown>;
  created_at: string;
};

/** Written exclusively by notify_expiring_trials() (see the create_business_notifications migration) — the app never inserts these rows directly. */
export type BusinessNotificationRow = {
  id: string;
  business_registration_id: string;
  owner_id: string | null;
  subscription_id: string;
  type: "trial-expiring-7" | "trial-expiring-3" | "trial-expiring-1" | "trial-expired";
  created_at: string;
  read_at: string | null;
};

/**
 * Hand-written, minimal Database type — matches this project's existing convention of typing data
 * by hand rather than pulling in codegen. Extend this if more tables are added later. Shape must
 * satisfy postgrest-js's GenericSchema (Tables/Views/Functions, and each table needs
 * Relationships) even though we don't use views, functions, or foreign-key relationships here.
 */
export type Database = {
  public: {
    Tables: {
      business_registrations: {
        Row: BusinessRegistrationRow;
        Insert: Omit<
          BusinessRegistrationRow,
          | "id"
          | "status"
          | "featured"
          | "verified"
          | "created_at"
          | "reviewed_at"
          | "rejection_reason"
          | "owner_id"
          | "plan_tier"
          | "category_ids"
          | "business_type"
          | "public_phone"
          | "public_whatsapp"
          | "public_email"
          | "address_type"
          | "cover_image"
          | "gallery"
          | "services"
          | "testimonials"
          | "owner_photo"
          | "opening_hours"
          | "social_links"
          | "promotion"
          | "trial_status"
          | "publication_consent"
          | "terms_accepted"
          | "trial_consent"
          | "dashboard_access_consent"
          | "management_token_hash"
          | "management_token_created_at"
          | "management_token_last_used_at"
          | "last_self_edit_at"
          | "selected_billing_interval"
          | "offer_code"
          | "privacy_consent"
          | "privacy_consent_at"
          | "privacy_policy_version"
          | "billing_test_enabled"
        > & {
          id?: string;
          status?: BusinessRegistrationRow["status"];
          featured?: boolean;
          verified?: boolean;
          rejection_reason?: string | null;
          owner_id?: string | null;
          plan_tier?: BusinessRegistrationRow["plan_tier"];
          category_ids?: BusinessRegistrationRow["category_ids"];
          business_type?: BusinessRegistrationRow["business_type"];
          public_phone?: BusinessRegistrationRow["public_phone"];
          public_whatsapp?: BusinessRegistrationRow["public_whatsapp"];
          public_email?: BusinessRegistrationRow["public_email"];
          address_type?: BusinessRegistrationRow["address_type"];
          cover_image?: BusinessRegistrationRow["cover_image"];
          gallery?: BusinessRegistrationRow["gallery"];
          services?: BusinessRegistrationRow["services"];
          testimonials?: BusinessRegistrationRow["testimonials"];
          owner_photo?: BusinessRegistrationRow["owner_photo"];
          opening_hours?: BusinessRegistrationRow["opening_hours"];
          social_links?: BusinessRegistrationRow["social_links"];
          promotion?: BusinessRegistrationRow["promotion"];
          trial_status?: BusinessRegistrationRow["trial_status"];
          publication_consent?: boolean;
          terms_accepted?: boolean;
          trial_consent?: boolean;
          dashboard_access_consent?: boolean;
          management_token_hash?: string | null;
          management_token_created_at?: string | null;
          management_token_last_used_at?: string | null;
          last_self_edit_at?: string | null;
          selected_billing_interval?: BusinessRegistrationRow["selected_billing_interval"];
          offer_code?: BusinessRegistrationRow["offer_code"];
          privacy_consent?: boolean;
          privacy_consent_at?: string | null;
          privacy_policy_version?: string | null;
          billing_test_enabled?: boolean;
        };
        Update: Partial<BusinessRegistrationRow>;
        Relationships: [];
      };
      admin_notifications: {
        Row: AdminNotificationRow;
        Insert: Omit<AdminNotificationRow, "id" | "created_at" | "updated_at"> & {
          id?: string;
          created_at?: string;
          updated_at?: string;
        };
        Update: Partial<AdminNotificationRow>;
        Relationships: [];
      };
      admin_notification_reads: {
        Row: { notification_id: string; admin_id: string; read_at: string };
        Insert: { notification_id: string; admin_id: string; read_at?: string };
        Update: { notification_id?: string; admin_id?: string; read_at?: string };
        Relationships: [];
      };
      admin_notification_preferences: {
        Row: AdminNotificationPreferencesRow;
        Insert: Omit<AdminNotificationPreferencesRow, "created_at" | "updated_at"> & {
          created_at?: string;
          updated_at?: string;
        };
        Update: Partial<AdminNotificationPreferencesRow>;
        Relationships: [];
      };
      admin_audit_log: {
        Row: AdminAuditLogRow;
        Insert: Omit<AdminAuditLogRow, "id" | "created_at"> & { id?: string; created_at?: string };
        Update: Partial<AdminAuditLogRow>;
        Relationships: [];
      };
      business_subscriptions: {
        Row: BusinessSubscriptionRow;
        Insert: Omit<
          BusinessSubscriptionRow,
          "id" | "created_at" | "updated_at" | "current_period_started_at" | "current_period_ends_at" | "canceled_at" | "billing_interval" | "price_amount_ils" | "price_version" | "is_launch_price" | "payment_failed_at" | "grace_period_ends_at" | "offer_code" | "trial_days" | "payment_provider" | "provider_subscription_id" | "provider_last_transaction_id" | "last_payment_succeeded_at" | "last_payment_failed_at" | "next_billing_at" | "payment_failure_reason"
        > & {
          billing_interval?: BusinessSubscriptionRow["billing_interval"];
          price_amount_ils?: number | null;
          price_version?: string | null;
          is_launch_price?: boolean | null;
          offer_code?: BusinessSubscriptionRow["offer_code"];
          trial_days?: number | null;
          payment_provider?: BusinessSubscriptionRow["payment_provider"];
          provider_subscription_id?: string | null;
          provider_last_transaction_id?: string | null;
          last_payment_succeeded_at?: string | null;
          last_payment_failed_at?: string | null;
          next_billing_at?: string | null;
          payment_failure_reason?: string | null;
          payment_failed_at?: string | null;
          grace_period_ends_at?: string | null;
          id?: string;
          created_at?: string;
          updated_at?: string;
          current_period_started_at?: string | null;
          current_period_ends_at?: string | null;
          canceled_at?: string | null;
        };
        Update: Partial<BusinessSubscriptionRow>;
        Relationships: [];
      };
      business_events_log: {
        Row: BusinessEventLogRow;
        Insert: Omit<BusinessEventLogRow, "id" | "created_at"> & { id?: string; created_at?: string };
        Update: Partial<BusinessEventLogRow>;
        Relationships: [];
      };
      business_notifications: {
        Row: BusinessNotificationRow;
        Insert: Omit<BusinessNotificationRow, "id" | "created_at"> & { id?: string; created_at?: string };
        Update: Partial<BusinessNotificationRow>;
        Relationships: [];
      };
      hero_gallery_images: {
        Row: HeroGalleryImageRow;
        Insert: Omit<HeroGalleryImageRow, "id" | "created_at"> & { id?: string; created_at?: string };
        Update: Partial<HeroGalleryImageRow>;
        Relationships: [];
      };
      site_content_pages: {
        Row: SiteContentPageRow;
        Insert: Omit<SiteContentPageRow, "updated_at"> & { updated_at?: string };
        Update: Partial<SiteContentPageRow>;
        Relationships: [];
      };
      business_analytics_events: {
        Row: AnalyticsEventRow;
        Insert: Omit<AnalyticsEventRow, "id" | "created_at"> & { id?: string; created_at?: string };
        Update: Partial<AnalyticsEventRow>;
        Relationships: [];
      };
      marketplace_listings: {
        Row: MarketplaceListingRow;
        Insert: Omit<
          MarketplaceListingRow,
          "id" | "created_at" | "updated_at" | "report_count" | "management_token_hash" | "management_token_created_at" | "management_token_last_used_at" | "privacy_consent" | "privacy_consent_at" | "privacy_policy_version"
        > & {
          id?: string;
          created_at?: string;
          updated_at?: string;
          report_count?: number;
          privacy_consent?: boolean;
          privacy_consent_at?: string | null;
          privacy_policy_version?: string | null;
          management_token_hash?: string | null;
          management_token_created_at?: string | null;
          management_token_last_used_at?: string | null;
        };
        Update: Partial<MarketplaceListingRow>;
        Relationships: [];
      };
      rate_limit_hits: {
        Row: { id: string; rate_key: string; created_at: string };
        Insert: { id?: string; rate_key: string; created_at?: string };
        Update: { id?: string; rate_key?: string; created_at?: string };
        Relationships: [];
      };
      profiles: {
        Row: ProfileRow;
        Insert: Omit<ProfileRow, "created_at" | "updated_at" | "role" | "privacy_consent" | "privacy_consent_at" | "privacy_policy_version"> & {
          created_at?: string;
          updated_at?: string;
          role?: ProfileRow["role"];
          privacy_consent?: boolean;
          privacy_consent_at?: string | null;
          privacy_policy_version?: string | null;
        };
        Update: Partial<ProfileRow>;
        Relationships: [];
      };
      business_reviews: {
        Row: BusinessReviewRow;
        Insert: Omit<BusinessReviewRow, "id" | "status" | "rejection_reason" | "created_at" | "reviewed_at"> & {
          id?: string;
          status?: BusinessReviewRow["status"];
          rejection_reason?: string | null;
          created_at?: string;
          reviewed_at?: string | null;
        };
        Update: Partial<BusinessReviewRow>;
        Relationships: [];
      };
      events: {
        Row: CommunityEventRow;
        Insert: Omit<CommunityEventRow, "id" | "created_at" | "updated_at" | "display_order"> & {
          id?: string;
          created_at?: string;
          updated_at?: string;
          display_order?: number;
        };
        Update: Partial<CommunityEventRow>;
        Relationships: [];
      };
      essential_numbers: {
        Row: EssentialNumberRow;
        Insert: Omit<EssentialNumberRow, "id" | "created_at" | "updated_at"> & {
          id?: string;
          created_at?: string;
          updated_at?: string;
        };
        Update: Partial<EssentialNumberRow>;
        Relationships: [];
      };
      contact_messages: {
        Row: ContactMessageRow;
        Insert: Omit<ContactMessageRow, "id" | "created_at" | "updated_at" | "status" | "page_path"> & {
          id?: string;
          page_path?: string | null;
          created_at?: string;
          updated_at?: string;
          status?: ContactMessageRow["status"];
        };
        Update: Partial<ContactMessageRow>;
        Relationships: [];
      };
      neighborhood_whatsapp_groups: {
        Row: WhatsAppGroupRow;
        Insert: Omit<WhatsAppGroupRow, "id" | "created_at" | "updated_at"> & {
          id?: string;
          created_at?: string;
          updated_at?: string;
        };
        Update: Partial<WhatsAppGroupRow>;
        Relationships: [];
      };
      business_slug_redirects: {
        Row: BusinessSlugRedirectRow;
        Insert: Omit<BusinessSlugRedirectRow, "id" | "created_at"> & { id?: string; created_at?: string };
        Update: Partial<BusinessSlugRedirectRow>;
        Relationships: [];
      };
      billing_payment_methods: {
        Row: BillingPaymentMethodRow;
        Insert: Omit<BillingPaymentMethodRow, "id" | "created_at" | "updated_at" | "provider" | "provider_customer_id" | "provider_payment_method_id"> & {
          id?: string;
          updated_at?: string;
          /** Required on purpose: billing_payment_methods.provider has no default (see the pending migration), so every insert names its provider. */
          provider: BillingPaymentMethodRow["provider"];
          provider_customer_id?: string | null;
          provider_payment_method_id?: string | null;
        };
        Update: Partial<BillingPaymentMethodRow>;
        Relationships: [];
      };
      billing_events: {
        Row: BillingEventRow;
        Insert: Omit<BillingEventRow, "id" | "received_at" | "processed_at" | "summary" | "error" | "business_registration_id" | "subscription_id" | "provider_subscription_id"> & {
          id?: string;
          summary?: Record<string, unknown>;
          error?: string | null;
          business_registration_id?: string | null;
          subscription_id?: string | null;
          provider_subscription_id?: string | null;
          processed_at?: string | null;
        };
        Update: Partial<BillingEventRow>;
        Relationships: [];
      };
      billing_transactions: {
        Row: BillingTransactionRow;
        Insert: Omit<BillingTransactionRow, "id" | "created_at" | "currency" | "business_registration_id" | "business_name" | "subscription_id" | "plan_id" | "billing_interval" | "offer_code" | "failure_reason" | "provider_status" | "provider_payment_id"> & {
          id?: string;
          currency?: string;
          provider_payment_id?: string | null;
          business_registration_id?: string | null;
          business_name?: string | null;
          subscription_id?: string | null;
          plan_id?: string | null;
          billing_interval?: BillingTransactionRow["billing_interval"];
          offer_code?: string | null;
          failure_reason?: string | null;
          provider_status?: string | null;
        };
        Update: Partial<BillingTransactionRow>;
        Relationships: [];
      };
      community_news: {
        Row: CommunityNewsRow;
        Insert: Omit<CommunityNewsRow, "id" | "created_at" | "updated_at" | "display_order"> & {
          id?: string;
          created_at?: string;
          updated_at?: string;
          display_order?: number;
        };
        Update: Partial<CommunityNewsRow>;
        Relationships: [];
      };
    };
    Views: {
      /** The only anon read surface for businesses — whitelisted columns over approved rows (see public-columns.ts). */
      public_business_listings: {
        Row: PublicBusinessRow;
        Relationships: [];
      };
    };
    Functions: {
      expire_due_trials: {
        Args: Record<string, never>;
        Returns: number;
      };
      notify_expiring_trials: {
        Args: Record<string, never>;
        Returns: number;
      };
      report_marketplace_listing: {
        Args: { listing_id: string };
        Returns: undefined;
      };
    };
  };
};
