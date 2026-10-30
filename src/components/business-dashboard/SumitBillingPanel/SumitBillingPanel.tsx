"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/Button";
import { SumitCardForm } from "@/components/business-dashboard/SumitCardForm/SumitCardForm";
import { cancelSumitSubscriptionAction, confirmSumitResumeAction, updateSumitCardAction } from "@/app/business/dashboard/sumit-subscription-actions";
import type { SumitBillingPanelData } from "@/lib/billing/customer-page-data";
import styles from "./SumitBillingPanel.module.css";

const formatDate = (iso: string) => new Date(iso).toLocaleDateString("he-IL", { year: "numeric", month: "long", day: "numeric", timeZone: "Asia/Jerusalem" });

/**
 * The billing section of "המנוי שלי" for a SUMIT subscription: the card, the way back after a failed charge, and cancelling.
 *
 *   - After a failed charge nothing is ever charged again by itself. Coming back takes two deliberate steps by the customer: replace the
 *     card, then confirm the exact amount - this panel shows only the step that is missing.
 *   - The amount shown is only a display: the server recomputes it, and refuses a different one.
 *   - Cancelling keeps the page live to the end of what was paid, keeps the content and refunds nothing automatically.
 * It never holds card data: the card form sends SUMIT's one-time token to the server action.
 */
export function SumitBillingPanel({ data }: { data: SumitBillingPanelData }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [showCardForm, setShowCardForm] = useState(false);
  const [confirmingCancel, setConfirmingCancel] = useState(false);
  const [consent, setConsent] = useState(false);
  const [message, setMessage] = useState<{ kind: "success" | "error"; text: string } | null>(null);

  const recovery = data.recovery;
  const afterFailure = data.status === "grace-period" || data.status === "past-due";

  function resume() {
    if (recovery.kind !== "ready") return;
    setMessage(null);
    const amount = recovery.amountAgorot;
    startTransition(async () => {
      const result = await confirmSumitResumeAction({ confirmedAmountAgorot: amount, consent: true });
      setMessage({ kind: result.status === "success" ? "success" : "error", text: result.message ?? "אירעה תקלה." });
      setConsent(false);
      router.refresh();
    });
  }

  function cancel() {
    setMessage(null);
    startTransition(async () => {
      const result = await cancelSumitSubscriptionAction();
      setMessage({ kind: result.status === "success" ? "success" : "error", text: result.message ?? "אירעה תקלה." });
      setConfirmingCancel(false);
      router.refresh();
    });
  }

  return (
    <section className={styles.panel} aria-labelledby="sumit-billing-heading">
      <h2 id="sumit-billing-heading" className={styles.heading}>
        אמצעי תשלום וחיוב
      </h2>

      <p className={styles.line}>{data.cardLast4 ? `כרטיס אשראי שמסתיים ב-${data.cardLast4}. פרטי הכרטיס נשמרים אצל חברת הסליקה בלבד.` : "כרטיס אשראי שמור אצל חברת הסליקה."}</p>
      {data.nextChargeAt && !data.canceled && <p className={styles.line}>החיוב הבא מתוכנן ל-{formatDate(data.nextChargeAt)}.</p>}

      {message && (
        <p className={message.kind === "success" ? styles.success : styles.error} role={message.kind === "success" ? "status" : "alert"}>
          {message.text}
        </p>
      )}

      {data.status === "grace-period" && data.graceEndsAt && (
        <p className={styles.alert} role="alert">
          החיוב האחרון לא הצליח. העסק ממשיך להיות מוצג עד {formatDate(data.graceEndsAt)}. לא נחייב שוב מעצמנו: כדי להמשיך, עדכנו כרטיס ואשרו את החיוב.
        </p>
      )}
      {data.status === "past-due" && (
        <p className={styles.alert} role="alert">
          החיוב לא הושלם ותקופת החסד הסתיימה, ולכן העמוד אינו מוצג כרגע. התוכן שלכם שמור. כדי להחזיר אותו, עדכנו כרטיס ואשרו את החיוב.
        </p>
      )}
      {data.canceled && (
        <p className={styles.line}>
          המנוי בוטל.{data.accessUntilIfCanceled ? ` העמוד יישאר מוצג עד ${formatDate(data.accessUntilIfCanceled)}.` : ""} לא יתבצעו חיובים נוספים והתוכן נשמר.
        </p>
      )}

      {afterFailure && !data.canceled && (
        <div className={styles.block}>
          {recovery.kind === "needs-card" && <p className={styles.line}>שלב 1 מתוך 2: עדכנו את כרטיס האשראי. אחרי העדכון תוכלו לאשר את החיוב.</p>}
          {recovery.kind === "ready" && (
            <>
              <p className={styles.line}>הכרטיס עודכן. שלב 2 מתוך 2: אשרו חיוב חד-פעמי כדי להחזיר את המנוי.</p>
              <label className={styles.check}>
                <input type="checkbox" checked={consent} onChange={(event) => setConsent(event.target.checked)} />
                <span>אני מאשר/ת חיוב של {data.resumeAmountLabel} (כולל מע״מ) בכרטיס שמסתיים ב-{data.cardLast4 ?? "שנשמר"} כדי לחדש את המנוי.</span>
              </label>
              <Button type="button" variant="accent" size="compact" disabled={!consent || pending} onClick={resume}>
                {pending ? "מבצע…" : `אישור וחיוב ${data.resumeAmountLabel}`}
              </Button>
            </>
          )}
          {recovery.kind === "in-progress" && <p className={styles.line}>חיוב קודם עדיין בבדיקה, ולכן אי אפשר לבצע חיוב נוסף כרגע. נחזור אליכם.</p>}
          {recovery.kind === "unavailable" && <p className={styles.line}>החיוב האוטומטי אינו פעיל כרגע, ולכן אי אפשר לחדש מכאן. פנו אלינו.</p>}
          {recovery.kind === "price-hold" && <p className={styles.line}>המחיר למנוי שלכם בתקופה הבאה טרם נקבע. לא נחייב אתכם, ניצור איתכם קשר.</p>}
          {recovery.kind === "needs-person" && <p className={styles.line}>המנוי שלכם דורש טיפול של הצוות שלנו. פנו אלינו ונסדר זאת.</p>}
        </div>
      )}

      {data.canUpdateCard && data.cardForm && (
        <div className={styles.block}>
          {!showCardForm ? (
            <Button type="button" variant="secondary" size="compact" onClick={() => setShowCardForm(true)}>
              {afterFailure ? "עדכון כרטיס אשראי" : "החלפת כרטיס אשראי"}
            </Button>
          ) : (
            <SumitCardForm
              companyId={data.cardForm.companyId}
              apiPublicKey={data.cardForm.apiPublicKey}
              registrationId={data.registrationId}
              saveAction={updateSumitCardAction}
              onCompleted={() => {
                setShowCardForm(false);
                setMessage({ kind: "success", text: afterFailure ? "הכרטיס עודכן. עכשיו אפשר לאשר את החיוב." : "הכרטיס עודכן. לא בוצע חיוב." });
                router.refresh();
              }}
            />
          )}
        </div>
      )}

      {data.canCancel && (
        <div className={styles.block}>
          {!confirmingCancel ? (
            <Button type="button" variant="secondary" size="compact" onClick={() => setConfirmingCancel(true)} disabled={pending}>
              ביטול המנוי
            </Button>
          ) : (
            <div role="alertdialog" aria-label="אישור ביטול המנוי">
              <p className={styles.line}>
                לבטל את המנוי? {data.accessUntilIfCanceled ? `העמוד יישאר מוצג עד ${formatDate(data.accessUntilIfCanceled)}` : "העמוד לא יישאר מוצג אחרי הביטול"}, התוכן יישמר, לא יתבצעו חיובים נוספים ולא מתבצע החזר כספי אוטומטי.
              </p>
              <div className={styles.row}>
                <Button type="button" variant="secondary" size="compact" onClick={() => setConfirmingCancel(false)} disabled={pending}>
                  חזרה
                </Button>
                <Button type="button" variant="accent" size="compact" onClick={cancel} disabled={pending}>
                  {pending ? "מבטל…" : "כן, לבטל את המנוי"}
                </Button>
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
