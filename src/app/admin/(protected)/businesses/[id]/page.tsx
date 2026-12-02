import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { getRegistrationById, getRegistrationSubscriptionRow } from "@/lib/admin/business-registrations";
import { getNotificationForEntity } from "@/lib/admin/notifications";
import { getCategoryLabel } from "@/data/business-categories";
import { formatNotificationDateTime } from "@/utils/admin-notification-format";
import { getAdminSubscriptionSummary, SUBSCRIPTION_STATUS_LABEL } from "@/lib/admin/subscription-summary";
import { Button } from "@/components/ui/Button";
import { ApproveRejectPanel } from "./ApproveRejectPanel";
import { DeleteBusinessButton } from "./DeleteBusinessButton";
import { BusinessPlanControl } from "./BusinessPlanControl";
import { BusinessOfferControl } from "./BusinessOfferControl";
import { BillingTestSection } from "./BillingTestSection";
import { getSavedPaymentMethodInfo } from "@/repositories/supabase-subscription-service";
import { describeSavedPaymentMethod, REJECT_APPROVED_BUSINESS_EXPLANATION } from "@/lib/admin/describe-saved-payment-method";
import { getAdminTrialStatusLabel } from "@/lib/admin/admin-trial-status";
import { getOffer } from "@/data/subscription-offers";
import { BusinessSlugControl } from "./BusinessSlugControl";
import { BusinessManagementLinkControl } from "./BusinessManagementLinkControl";
import { retryNotificationEmailAction } from "./actions";
import { toBusinessPlanId } from "@/utils/map-registration-to-business";
import { checkBusinessManagementEligibility, BUSINESS_MANAGEMENT_INELIGIBILITY_MESSAGE } from "@/utils/business-management-access";
import styles from "./detail.module.css";

const PLAN_TIER_LABEL: Record<string, string> = { free: "חינמי", plus: "Plus", premium: "Premium" };

export const dynamic = "force-dynamic";

const STATUS_LABEL: Record<string, string> = {
  pending: "ממתין לאישור",
  approved: "מאושר — מוצג באתר",
  rejected: "נדחה",
};

const EMAIL_STATUS_LABEL: Record<string, string> = {
  pending: "ממתין לשליחה",
  sent: "נשלח",
  failed: "שליחה נכשלה",
  skipped: "לא נשלח (מצב הדגמה / כבוי בהגדרות)",
};

type BusinessDetailPageProps = {
  params: Promise<{ id: string }>;
};

export async function generateMetadata({ params }: BusinessDetailPageProps): Promise<Metadata> {
  const { id } = await params;
  const registration = await getRegistrationById(id);
  return { title: registration ? `${registration.business_name} | ניהול הפורטל` : "עסק | ניהול הפורטל", robots: { index: false, follow: false } };
}

export default async function AdminBusinessDetailPage({ params }: BusinessDetailPageProps) {
  const { id } = await params;
  const registration = await getRegistrationById(id);
  if (!registration) notFound();

  const notification = await getNotificationForEntity("business-registration", id);
  const subscriptionRow = registration.plan_tier !== "free" ? await getRegistrationSubscriptionRow(registration.id) : null;
  // Only whether a card was saved in registration step 6, and its mask. The token itself is never read on this page.
  const savedMethod = registration.plan_tier !== "free" ? await getSavedPaymentMethodInfo(registration.id) : null;
  const subscriptionSummary = registration.status === "approved" ? await getAdminSubscriptionSummary(registration, new Date()) : null;

  return (
    <div className={styles.page}>
      <Link href="/admin/businesses" className={styles.back}>
        ← חזרה לרשימת העסקים
      </Link>

      <div className={styles.header}>
        <div>
          <h1 className={styles.title}>{registration.business_name}</h1>
          <p className={styles.meta}>
            {getCategoryLabel(registration.category_id) ?? registration.category_id} · נשלח {formatNotificationDateTime(registration.created_at)}
          </p>
        </div>
        <span className={styles.statusBadge}>{STATUS_LABEL[registration.status]}</span>
      </div>

      <div className={styles.actions}>
        <Button href={`/admin/businesses/${registration.id}/edit`} variant="secondary">
          עריכת פרטי העסק
        </Button>
        <DeleteBusinessButton registrationId={registration.id} businessName={registration.business_name} redirectTo="/admin/businesses" />
      </div>

      {registration.status === "rejected" && registration.rejection_reason && (
        <p className={styles.rejectionNotice}>סיבת הדחייה: {registration.rejection_reason}</p>
      )}

      <section className={styles.section} aria-labelledby="plan-heading">
        <h2 id="plan-heading" className={styles.sectionTitle}>
          חבילה נבחרת
        </h2>
        <dl className={styles.detailsGrid}>
          <div>
            <dt>חבילה</dt>
            <dd>{PLAN_TIER_LABEL[registration.plan_tier] ?? registration.plan_tier}</dd>
          </div>
          {registration.plan_tier !== "free" && (
            <>
              <div>
                <dt>סטטוס חודש ניסיון</dt>
                <dd>{getAdminTrialStatusLabel(registration.trial_status, subscriptionRow)}</dd>
              </div>
              <div>
                <dt>תמונות</dt>
                <dd>{(registration.cover_image ? 1 : 0) + (registration.gallery?.length ?? 0)}</dd>
              </div>
              <div>
                <dt>שירותים</dt>
                <dd>{registration.services?.length ?? 0}</dd>
              </div>
              {registration.promotion && (
                <div>
                  <dt>מבצע</dt>
                  <dd>{registration.promotion.title}</dd>
                </div>
              )}
              {registration.plan_tier === "premium" && (
                <div>
                  <dt>הסכמה לגישה לאזור אישי</dt>
                  <dd>{registration.dashboard_access_consent ? "אושרה" : "לא אושרה"}</dd>
                </div>
              )}
            </>
          )}
        </dl>
      </section>

      {registration.plan_tier !== "free" && savedMethod && (
        <section className={styles.section} aria-labelledby="payment-method-heading">
          <h2 id="payment-method-heading" className={styles.sectionTitle}>
            אמצעי תשלום
          </h2>
          <p className={styles.description}>{describeSavedPaymentMethod(savedMethod, registration.status, registration.offer_code)}</p>
        </section>
      )}

      <BusinessPlanControl
        businessId={registration.id}
        selectedPlanId={toBusinessPlanId(registration.plan_tier)}
        currentActivePlanId={toBusinessPlanId(registration.active_plan_id)}
      />

      {registration.plan_tier !== "free" && (
        <BusinessOfferControl
          businessId={registration.id}
          currentOfferCode={registration.offer_code}
          frozenTrial={
            subscriptionRow
              ? { offerCode: subscriptionRow.offer_code, trialDays: subscriptionRow.trial_days, trialStartedAt: subscriptionRow.trial_started_at, trialEndsAt: subscriptionRow.trial_ends_at }
              : null
          }
        />
      )}

      {registration.plan_tier !== "free" && (
        <BillingTestSection businessId={registration.id} enabled={registration.billing_test_enabled === true} hasPayMeSubscription={subscriptionRow?.payment_provider === "payme"} />
      )}

      <BusinessSlugControl
        businessId={registration.id}
        businessName={registration.business_name}
        currentSlug={registration.slug}
        isLive={subscriptionSummary?.access.canOpenProfile ?? false}
      />

      {(registration.plan_tier === "premium" || registration.active_plan_id === "premium") && (
        <BusinessManagementLinkControl
          businessId={registration.id}
          hasExistingToken={Boolean(registration.management_token_hash)}
          dashboardAccessConsent={registration.dashboard_access_consent}
          ineligibilityReason={(() => {
            const eligibility = checkBusinessManagementEligibility(registration);
            return eligibility.eligible ? null : BUSINESS_MANAGEMENT_INELIGIBILITY_MESSAGE[eligibility.reason];
          })()}
        />
      )}

      <section className={styles.section} aria-labelledby="description-heading">
        <h2 id="description-heading" className={styles.sectionTitle}>
          תיאור
        </h2>
        <p className={styles.description}>{registration.description}</p>
        {registration.short_description && <p className={styles.description}>{registration.short_description}</p>}
      </section>

      <section className={styles.section} aria-labelledby="details-heading">
        <h2 id="details-heading" className={styles.sectionTitle}>
          פרטי קשר
        </h2>
        <dl className={styles.detailsGrid}>
          <div>
            <dt>איש/אשת קשר</dt>
            <dd>{registration.contact_name}</dd>
          </div>
          {registration.phone && (
            <div>
              <dt>טלפון</dt>
              <dd dir="ltr">{registration.phone}</dd>
            </div>
          )}
          {registration.whatsapp_phone && (
            <div>
              <dt>וואטסאפ</dt>
              <dd dir="ltr">{registration.whatsapp_phone}</dd>
            </div>
          )}
          {registration.email && (
            <div>
              <dt>אימייל</dt>
              <dd dir="ltr">{registration.email}</dd>
            </div>
          )}
          {registration.website_url && (
            <div>
              <dt>אתר</dt>
              <dd dir="ltr">{registration.website_url}</dd>
            </div>
          )}
          {registration.address && (
            <div>
              <dt>כתובת</dt>
              <dd>{registration.address}</dd>
            </div>
          )}
          {registration.service_area && (
            <div>
              <dt>אזור שירות</dt>
              <dd>{registration.service_area}</dd>
            </div>
          )}
        </dl>
      </section>

      {subscriptionSummary && (
        <section className={styles.section}>
          <h2 className={styles.sectionTitle}>מצב הופעה באתר ומנוי</h2>
          <dl className={styles.detailsGrid}>
            <div>
              <dt>סוג כרטיס</dt>
              <dd>
                {subscriptionSummary.access.tier === "premium"
                  ? "עמוד מלא (Premium)"
                  : subscriptionSummary.access.tier === "plus"
                    ? "עמוד מלא (Plus)"
                    : "רישום בסיסי"}
              </dd>
            </div>
            <div>
              <dt>סטטוס מנוי</dt>
              <dd>
                {subscriptionSummary.subscription
                  ? (SUBSCRIPTION_STATUS_LABEL[subscriptionSummary.subscription.status] ?? subscriptionSummary.subscription.status)
                  : "לא הופעל ניסיון עדיין"}
              </dd>
            </div>
            {subscriptionSummary.subscription && (
              <>
                <div>
                  <dt>תחילת תקופת ניסיון</dt>
                  <dd>{formatNotificationDateTime(subscriptionSummary.subscription.trialStartedAt)}</dd>
                </div>
                <div>
                  <dt>סיום תקופת ניסיון</dt>
                  <dd>{formatNotificationDateTime(subscriptionSummary.subscription.trialEndsAt)}</dd>
                </div>
                {subscriptionSummary.daysRemaining !== null && (
                  <div>
                    <dt>ימים שנותרו לניסיון</dt>
                    <dd>{subscriptionSummary.daysRemaining}</dd>
                  </div>
                )}
                <div>
                  <dt>ניסיון נוצל</dt>
                  <dd>כן — לא ניתן להפעיל ניסיון נוסף להרשמה זו</dd>
                </div>
              </>
            )}
            <div>
              <dt>עמוד ציבורי</dt>
              <dd>{subscriptionSummary.access.canOpenProfile ? "פעיל" : "לא פעיל — מוצג בארכיון ככרטיס בסיסי בלבד"}</dd>
            </div>
            <div>
              <dt>קידום Premium (עמוד הבית וראשון בעמוד העסקים)</dt>
              <dd>{subscriptionSummary.access.isPromoted ? "פעיל" : "לא פעיל — רק עסק Premium משלם מקודם, לא בתקופת ניסיון"}</dd>
            </div>
          </dl>
          {subscriptionSummary.access.canOpenProfile ? (
            <Link href={`/businesses/${registration.slug}`} target="_blank" rel="noreferrer" className={styles.previewLink}>
              פתיחת עמוד העסק באתר ↗
            </Link>
          ) : (
            <p className={styles.meta}>
              אין עדיין עמוד עסק ציבורי — יופעל אוטומטית כאשר בעל/ת העסק יפעילו ניסיון או מנוי פעיל להרשמה זו.
            </p>
          )}
        </section>
      )}

      {notification && (
        <section className={styles.section} aria-labelledby="email-heading">
          <h2 id="email-heading" className={styles.sectionTitle}>
            מייל התראה לאדמין
          </h2>
          <div className={styles.emailStatusRow}>
            <span className={styles.emailStatusBadge}>{EMAIL_STATUS_LABEL[notification.email_status]}</span>
            <span className={styles.meta}>נסיונות: {notification.email_attempts}/3</span>
          </div>
          {notification.email_error && <p className={styles.emailError}>{notification.email_error}</p>}
          {notification.email_status === "failed" && notification.email_attempts < 3 && (
            <form action={retryNotificationEmailAction.bind(null, notification.id)}>
              <Button type="submit" variant="secondary" size="compact">
                ניסיון שליחה חוזר
              </Button>
            </form>
          )}
        </section>
      )}

      {registration.status === "approved" && (
        <section className={styles.section} aria-labelledby="hide-business-heading">
          <h2 id="hide-business-heading" className={styles.sectionTitle}>
            הסתרת העסק
          </h2>
          <p className={styles.description}>{REJECT_APPROVED_BUSINESS_EXPLANATION}</p>
          <ApproveRejectPanel registrationId={registration.id} businessName={registration.business_name} activation={null} mode="approved" />
        </section>
      )}

      {registration.status === "pending" && (
        <ApproveRejectPanel
          registrationId={registration.id}
          businessName={registration.business_name}
          activation={
            registration.plan_tier !== "free" && savedMethod
              ? { hasPaymentMethod: savedMethod.hasPaymentMethod, cardMask: savedMethod.cardMask, provider: savedMethod.provider, offerLabel: getOffer(registration.offer_code).groupLabel, trialDays: getOffer(registration.offer_code).trialDays }
              : null
          }
        />
      )}
    </div>
  );
}
