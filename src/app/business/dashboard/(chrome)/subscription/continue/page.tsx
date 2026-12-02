import type { Metadata } from "next";
import Link from "next/link";
import { getSupabaseSessionUser } from "@/lib/supabase/server-client";
import { getSumitRegistrationPayment } from "@/lib/sumit/registration-access";
import { getOwnerContinueState } from "@/repositories/continue-subscription-service";
import { continueCardCopy } from "@/data/trial-lifecycle-copy";
import { formatPriceWithInterval } from "@/data/subscription-pricing";
import { ContinueSubscriptionCard } from "@/components/business-dashboard/ContinueSubscriptionCard/ContinueSubscriptionCard";
import styles from "../subscription.module.css";

export const metadata: Metadata = { title: "המשך המנוי | דשבורד | נווה שמיר", robots: { index: false, follow: false } };

const formatDay = (date: Date) => date.toLocaleDateString("he-IL", { timeZone: "Asia/Jerusalem", day: "numeric", month: "long", year: "numeric" });

/**
 * Where the payment link of the trial emails leads (CONTINUE_SUBSCRIPTION_PATH). Everything is decided on the server from the signed-in
 * owner: which business, whether there is anything to continue (decideContinueSubscription), and whether the card form may be shown at all
 * (the SUMIT experiment gate - only the test organization and SUMIT_TEST_EMAILS, like the registration card step). No card form is ever
 * shown for a business that has nothing to continue.
 */
export default async function ContinueSubscriptionPage() {
  const sessionUser = await getSupabaseSessionUser();
  if (!sessionUser) return <p className={styles.notice}>יש להתחבר כדי להמשיך את המנוי.</p>;

  const state = await getOwnerContinueState(sessionUser.id);
  const back = (
    <Link href="/business/dashboard/subscription" className={styles.notice}>
      חזרה לדף המנוי
    </Link>
  );

  if (!state || state.option.kind === "not-applicable") {
    return (
      <div className={styles.wrap}>
        <h1 className={styles.title}>המשך המנוי</h1>
        <p className={styles.notice}>אין כרגע מנוי ניסיון להמשיך בחשבון הזה.</p>
        {back}
      </div>
    );
  }

  const name = state.businessName || "העסק שלכם";
  const { option } = state;

  if (option.kind === "purged") {
    return (
      <div className={styles.wrap}>
        <h1 className={styles.title}>המשך המנוי של {name}</h1>
        <p className={styles.notice}>התוכן של העמוד כבר נמחק, ולכן אין מה להחזיר. כרטיס העסק במסלול החינמי ממשיך להופיע. כדי לפתוח עמוד מלא מחדש, פנו אלינו.</p>
        {back}
      </div>
    );
  }

  if (option.kind === "already-continuing") {
    return (
      <div className={styles.wrap}>
        <h1 className={styles.title}>המשך המנוי של {name}</h1>
        <p className={styles.notice}>כבר שמרתם כרטיס, והמנוי ימשיך. החיוב הראשון יתבצע ב-{formatDay(option.firstChargeAt)}, בסוף הניסיון.</p>
        {back}
      </div>
    );
  }

  const payment = getSumitRegistrationPayment(sessionUser.email);
  const price = state.price ? formatPriceWithInterval(state.price.amountIls, state.price.interval) : null;
  return (
    <div className={styles.wrap}>
      <h1 className={styles.title}>המשך המנוי של {name}</h1>
      <p className={styles.notice}>
        {option.kind === "in-trial"
          ? `תקופת הניסיון מסתיימת ב-${formatDay(option.firstChargeAt)}. כדי שהעמוד ימשיך להופיע במלואו, שמרו כרטיס אשראי. לא מתבצע חיוב עכשיו.`
          : `תקופת הניסיון הסתיימה והעסק עבר למסלול החינמי. התוכן שלכם שמור עד ${formatDay(option.purgeAt)}, ואפשר להחזיר את העמוד המלא.`}
      </p>
      {payment ? (
        <ContinueSubscriptionCard
          companyId={payment.companyId}
          apiPublicKey={payment.apiPublicKey}
          registrationId={state.registrationId}
          copy={continueCardCopy(option, price)}
          doneMessage={
            option.kind === "in-trial"
              ? `הכרטיס נשמר והמנוי ימשיך. החיוב הראשון יתבצע ב-${formatDay(option.firstChargeAt)}.`
              : "הכרטיס נשמר. העמוד המלא יחזור מיד אחרי שהחיוב הראשון יעבור."
          }
        />
      ) : (
        <p className={styles.notice}>התשלום באתר עדיין לא פתוח. כדי להמשיך את המנוי, פנו אלינו ונשמח לעזור.</p>
      )}
      {back}
    </div>
  );
}
