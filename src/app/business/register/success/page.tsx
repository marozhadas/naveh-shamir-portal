import type { Metadata } from "next";
import Link from "next/link";
import { ConnectedHeader } from "@/editor/connected/ConnectedHeader";
import { Footer } from "@/components/layout/Footer";
import { Button } from "@/components/ui/Button";
import { defaultFooterSettings } from "@/editor/config/editor-defaults";
import { SUCCESS_PAYMENT_SAVED } from "@/lib/sumit/registration-copy";
import { trialStartedLines } from "@/data/trial-lifecycle-copy";
import styles from "./success.module.css";

const PLAN_NAME: Record<string, string> = { plus: "Plus", premium: "Premium", free: "חינמי" };

type SuccessPageProps = {
  searchParams: Promise<{ plan?: string; payment?: string; trial?: string; ends?: string }>;
};

export async function generateMetadata({ searchParams }: SuccessPageProps): Promise<Metadata> {
  const { plan } = await searchParams;
  return {
    title: plan === "premium" ? "ההרשמה לחבילת Premium התקבלה | נווה שמיר" : "ההרשמה התקבלה | נווה שמיר",
    robots: { index: false, follow: false },
  };
}

export default async function RegisterSuccessPage({ searchParams }: SuccessPageProps) {
  const { plan, payment, trial, ends } = await searchParams;
  // trial=started: the no-card trial of 2026-12-02 really started and the business is live. `ends` is only DISPLAYED
  // (the real end date lives on the subscription row); an invalid value just drops the date-specific lines.
  const trialEndsAt = trial === "started" && typeof ends === "string" && !Number.isNaN(Date.parse(ends)) ? ends : null;
  // payment=saved: the card was saved in registration step 6. Nothing is charged or started yet - the business waits for approval.
  const paymentSaved = payment === "saved" && (plan === "plus" || plan === "premium");
  const planName = plan ? (PLAN_NAME[plan] ?? plan) : null;
  const isPremium = plan === "premium";
  // Plus/Premium registration requires a signed-in account, so the business is already in that account's personal area (as pending).
  const hasAccount = plan === "plus" || plan === "premium";

  return (
    <>
      <a href="#main-content" className="skip-link">
        דלגו לתוכן הראשי
      </a>
      <ConnectedHeader />
      <main id="main-content">
        <div className={styles.container}>
          <h1 className={styles.title}>{trialEndsAt ? "העסק שלכם באוויר!" : isPremium ? "ההרשמה לחבילת Premium התקבלה" : "ההרשמה התקבלה בהצלחה"}</h1>
          {trialEndsAt ? (
            <>
              {planName && <p className={styles.planLine}>מסלול: {planName}</p>}
              {trialStartedLines(trialEndsAt).map((line) => (
                <p key={line} className={styles.description}>
                  {line}
                </p>
              ))}
            </>
          ) : (
          <>
          <p className={styles.description}>
            {isPremium
              ? "קיבלנו את פרטי העסק שלכם. לאחר בדיקה ואישור נעדכן אתכם בהמשך תהליך הפעלת החבילה."
              : "קיבלנו את פרטי העסק שלכם. הצוות שלנו יעבור על ההרשמה ויעדכן אתכם לאחר הבדיקה."}
          </p>
          {planName && !isPremium && <p className={styles.planLine}>מסלול: {planName}</p>}
          <p className={styles.disclaimer}>
            {paymentSaved
              ? SUCCESS_PAYMENT_SAVED
              : isPremium
              ? "העסק כבר מופיע באזור האישי שלכם כממתין לאישור. הפעלת חבילת Premium תתבצע לאחר אישור העסק."
              : hasAccount
                ? "העסק כבר מופיע באזור האישי שלכם כממתין לאישור. ימי הניסיון עדיין לא התחילו, ונפעיל אותם בהקדם."
                : "ימי הניסיון עדיין לא התחילו. הם יופעלו לאחר אישור העסק."}
          </p>
          </>
          )}
          <div className={styles.actions}>
            {hasAccount && (
              <Button href="/business/dashboard" variant="accent">
                לאזור האישי
              </Button>
            )}
            <Button href="/" variant="secondary">
              חזרה לעמוד הבית
            </Button>
            <Button href="/business/plans" variant="secondary">
              צפייה בחבילות
            </Button>
          </div>
          <p className={styles.smallPrint}>
            שאלות? אפשר לחזור אל <Link href="/business/plans">עמוד החבילות</Link> בכל שלב.
          </p>
        </div>
      </main>
      <Footer settings={defaultFooterSettings} />
    </>
  );
}
