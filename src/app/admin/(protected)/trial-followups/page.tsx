import type { Metadata } from "next";
import Link from "next/link";
import { loadTrialFollowups } from "@/lib/admin/trial-followups-data";
import { telHref, type FollowupItem } from "@/lib/admin/trial-followups";
import { HandledForm } from "./HandledForm";
import styles from "../billing/billing.module.css";

export const metadata: Metadata = { title: "לפנות אליהם | ניהול הפורטל", robots: { index: false, follow: false } };
export const dynamic = "force-dynamic";

const OUTCOME: Record<FollowupItem["outcome"], string> = {
  waiting: "עדיין לא המשיך",
  continued: "שמר כרטיס וממשיך",
  paying: "משלם",
  "moved-to-free": "עבר לחינמי",
};

const fmtDay = (iso: string | null) => (iso ? new Intl.DateTimeFormat("he-IL", { timeZone: "Asia/Jerusalem", day: "numeric", month: "numeric", year: "numeric" }).format(new Date(iso)) : "לא ידוע");

function Contact({ item }: { item: FollowupItem }) {
  const tel = telHref(item.phone);
  return (
    <ul>
      <li>איש קשר: {item.contactName ?? "לא צוין"}</li>
      <li>טלפון: {tel ? <a href={tel}>{item.phone}</a> : (item.phone ?? "לא צוין")}</li>
      <li>מייל: {item.email ? <a href={`mailto:${item.email}`}>{item.email}</a> : "לא צוין"}</li>
    </ul>
  );
}

/** The admin "to contact" list (business model of 2026-12-02): businesses whose free trial reached day 10 without a card. Read only, except the "handled" mark. */
export default async function TrialFollowupsPage() {
  const view = await loadTrialFollowups();
  return (
    <div className={styles.page}>
      <h1 className={styles.title}>לפנות אליהם</h1>
      <p className={styles.lead}>עסקים שתקופת הניסיון שלהם הגיעה ליום 10 בלי כרטיס. הלקוח קיבל מייל עם קישור לתשלום; כאן רואים את מי כדאי להתקשר ולשאול אם ממשיך.</p>

      {view.error && <p className={styles.notice}>{view.error}</p>}

      <section aria-labelledby="open-followups">
        <h2 id="open-followups" className={styles.sectionTitle}>פתוחים ({view.open.length})</h2>
        {view.open.length === 0 ? (
          <p className={styles.empty}>אין כרגע עסקים לפנות אליהם.</p>
        ) : (
          view.open.map((item) => (
            <article key={item.registrationId} className={styles.status}>
              <h3>
                <Link href={`/admin/businesses/${item.registrationId}`}>{item.businessName}</Link>
              </h3>
              <p>
                {item.planLabel} · הניסיון מסתיים ב-{fmtDay(item.trialEndsAt)}
                {item.daysLeft !== null ? ` (${item.daysLeft === 0 ? "היום או שכבר הסתיים" : `עוד ${item.daysLeft} ימים`})` : ""} · <strong>{OUTCOME[item.outcome]}</strong>
              </p>
              <Contact item={item} />
              <HandledForm registrationId={item.registrationId} />
            </article>
          ))
        )}
      </section>

      {view.handled.length > 0 && (
        <section aria-labelledby="handled-followups">
          <h2 id="handled-followups" className={styles.sectionTitle}>טופלו לאחרונה</h2>
          <ul>
            {view.handled.map((item) => (
              <li key={item.registrationId}>
                <Link href={`/admin/businesses/${item.registrationId}`}>{item.businessName}</Link> · טופל ב-{fmtDay(item.handledAt)} · {OUTCOME[item.outcome]}
                {item.note ? ` · ${item.note}` : ""}
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
