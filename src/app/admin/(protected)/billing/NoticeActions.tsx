"use client";

import { useActionState } from "react";
import { Button } from "@/components/ui/Button";
import { resolveNoticeAction, type BillingActionState } from "./actions";
import styles from "./billing.module.css";

/** What a person can do with a customer notice that stopped. None of these sends an email by itself. */
export function NoticeActions({ noticeId, uncertain }: { noticeId: string; uncertain: boolean }) {
  const [state, action, pending] = useActionState<BillingActionState, FormData>(resolveNoticeAction, null);
  return (
    <details className={styles.details}>
      <summary>טיפול בהודעה</summary>
      <form action={action} className={styles.form}>
        <input type="hidden" name="noticeId" value={noticeId} />
        <p className={styles.hint}>
          {uncertain ? "ייתכן שהספק קיבל את ההודעה. אחרי 24 שעות הספק כבר לא יזהה שליחה חוזרת כאותה הודעה, ולכן אין שליחה אוטומטית נוספת. " : "ההודעה נכשלה חמש פעמים. "}
          בדקו בלוח של Resend לפני שבוחרים.
        </p>
        <label className={styles.field}>
          מה לעשות
          <select name="action" required defaultValue="">
            <option value="" disabled>
              בחרו
            </option>
            <option value="sent">בדקתי: ההודעה נמסרה ללקוח</option>
            <option value="resend">לשלוח שוב (אני מקבלת סיכון להודעה כפולה)</option>
            <option value="abandon">לא לשלוח, הנושא טופל</option>
          </select>
        </label>
        <label className={styles.field}>
          הערה (מה בדקתם, לפחות 10 תווים)
          <textarea name="note" required minLength={10} rows={3} />
        </label>
        <Button type="submit" variant="secondary" size="compact" disabled={pending}>
          {pending ? "שומר…" : "שמירת הטיפול"}
        </Button>
        {state && (
          <p className={state.ok ? styles.success : styles.error} role={state.ok ? "status" : "alert"}>
            {state.message}
          </p>
        )}
      </form>
    </details>
  );
}
