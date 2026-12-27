import type { Metadata } from "next";
import Link from "next/link";
import { loadBillingAttentionView } from "@/lib/admin/billing-attention-data";
import { AttemptActions } from "./AttemptActions";
import { NoticeActions } from "./NoticeActions";
import styles from "./billing.module.css";

export const metadata: Metadata = { title: "חיובים לטיפול | ניהול הפורטל", robots: { index: false, follow: false } };
export const dynamic = "force-dynamic";

function fmtDateTime(iso: string): string {
  return new Intl.DateTimeFormat("he-IL", { timeZone: "Asia/Jerusalem", day: "numeric", month: "numeric", hour: "2-digit", minute: "2-digit" }).format(new Date(iso));
}

export default async function BillingAttentionPage() {
  const view = await loadBillingAttentionView();

  return (
    <div className={styles.page}>
      <h1 className={styles.title}>חיובים לטיפול</h1>
      <p className={styles.lead}>חיובים שהתוצאה שלהם לא הוכרעה, ופריטים שדורשים החלטה. אף פעולה במסך הזה לא מחייבת לקוח.</p>

      <section className={styles.status} aria-label="מצב המתגים">
        {view.error ? (
          <p className={styles.notice}>{view.error}</p>
        ) : (
          <ul>
            <li>החיוב האוטומטי במסד הנתונים: <strong>{view.settings?.automaticBillingEnabled ? "פעיל" : "כבוי"}</strong>{view.settings?.automaticBillingEnabled && view.settings.pilotOnly ? " (קבוצת פיילוט בלבד)" : ""}</li>
            <li>נקודת הקצה לתזמון: <strong>{view.runnerEndpointEnabled ? "מופעלת בהגדרות הסביבה" : "כבויה"}</strong></li>
            <li>הודעות כשל ללקוחות מחוברות: <strong>{view.settings?.customerFailureNoticesReady ? "כן" : "לא (חיוב אמיתי בפרודקשן חסום)"}</strong></li>
          </ul>
        )}
      </section>

      <section aria-labelledby="customer-notices">
        <h2 id="customer-notices" className={styles.sectionTitle}>הודעות ללקוחות על חיובים</h2>
        {!view.notices ? (
          <p className={styles.empty}>אין נתונים (המיגרציה של ההודעות עדיין לא הוחלה).</p>
        ) : (
          <>
            <p className={styles.lead}>
              נשלחו: <strong>{view.notices.sent}</strong> · ממתינות: <strong>{view.notices.pending + view.notices.sending}</strong> · תוצאה לא ודאית: <strong>{view.notices.uncertain}</strong> · נכשלו סופית: <strong>{view.notices.failed}</strong>
            </p>
            {view.notices.needsPerson.length > 0 && (
              <ul className={styles.cards}>
                {view.notices.needsPerson.map((notice) => (
                  <li key={notice.id} className={styles.card}>
                    <div className={styles.cardHead}>
                      <span className={styles.business}>{notice.businessName}</span>
                      <span className={styles.badge}>{notice.status === "uncertain" ? "שליחה לא ודאית" : "נכשלה חמש פעמים"}</span>
                    </div>
                    {notice.lastError && <p className={styles.hint}>{notice.lastError}</p>}
                    <NoticeActions noticeId={notice.id} uncertain={notice.status === "uncertain"} />
                  </li>
                ))}
              </ul>
            )}
            {view.notices.pending + view.notices.failed + view.notices.uncertain > 0 && (
              <p className={styles.notice}>
                יש לקוחות שעדיין לא קיבלו הודעה על חיוב שנכשל{view.notices.oldestWaitingAt ? " (הוותיקה ביותר מ-" + fmtDateTime(view.notices.oldestWaitingAt) + ")" : ""}.
                {view.notices.lastResult === "skipped" ? " לא מחובר ספק דוא״ל, ולכן דבר לא נשלח. חיוב אמיתי בפרודקשן נשאר חסום עד שההודעות מחוברות." : ""}
              </p>
            )}
          </>
        )}
      </section>

      <section aria-labelledby="open-attempts">
        <h2 id="open-attempts" className={styles.sectionTitle}>ניסיונות חיוב פתוחים</h2>
        {view.attempts.length === 0 ? (
          <p className={styles.empty}>אין חיובים הממתינים להכרעה.</p>
        ) : (
          <ul className={styles.cards}>
            {view.attempts.map((attempt) => (
              <li key={attempt.attemptId} className={`${styles.card} ${attempt.urgent ? styles.urgent : ""}`}>
                <div className={styles.cardHead}>
                  <Link href={`/admin/businesses/${attempt.registrationId}`} className={styles.business}>{attempt.businessName}</Link>
                  <span className={styles.badge}>{attempt.statusLabel}</span>
                </div>
                <dl className={styles.facts}>
                  <div><dt>סוג</dt><dd>{attempt.cycleLabel}</dd></div>
                  <div><dt>סכום</dt><dd>{attempt.amountLabel}</dd></div>
                  <div><dt>פתוח כבר</dt><dd>{attempt.ageLabel}</dd></div>
                  <div><dt>הבקשה</dt><dd>{attempt.requestSentLabel}</dd></div>
                  <div><dt>התאמה</dt><dd>{attempt.reconciliationLabel}</dd></div>
                  {attempt.providerPaymentId && <div><dt>מזהה תשלום אצל הספק</dt><dd dir="ltr">{attempt.providerPaymentId}</dd></div>}
                </dl>
                {attempt.reconciliationNote && <p className={styles.hint}>{attempt.reconciliationNote}</p>}
                <AttemptActions attemptId={attempt.attemptId} canReconcile={attempt.canReconcile} canRecordPayment={attempt.canRecordPayment} />
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby="attention-items">
        <h2 id="attention-items" className={styles.sectionTitle}>פריטים שדורשים טיפול</h2>
        {view.events.length === 0 ? (
          <p className={styles.empty}>אין פריטים.</p>
        ) : (
          <ul className={styles.events}>
            {view.events.map((event) => (
              <li key={event.id}>
                <span className={styles.eventTime}>{fmtDateTime(event.receivedAt)}</span>
                {event.registrationId ? <Link href={`/admin/businesses/${event.registrationId}`}>{event.businessName}</Link> : <span>{event.businessName}</span>}
                <span>{event.message}</span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
