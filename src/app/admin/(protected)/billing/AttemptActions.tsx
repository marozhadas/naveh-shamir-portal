"use client";

import { useActionState } from "react";
import { Button } from "@/components/ui/Button";
import { recordPaymentAction, reconcileAttemptAction, releaseAttemptAction, type BillingActionState } from "./actions";
import styles from "./billing.module.css";

function Message({ state }: { state: BillingActionState }) {
  if (!state) return null;
  return (
    <p className={state.ok ? styles.success : styles.error} role={state.ok ? "status" : "alert"}>
      {state.message}
    </p>
  );
}

/** The three things a person can do with an uncertain charge. Nothing here charges. */
export function AttemptActions({ attemptId, canReconcile, canRecordPayment }: { attemptId: string; canReconcile: boolean; canRecordPayment: boolean }) {
  const [reconcileState, reconcileAction, reconciling] = useActionState(reconcileAttemptAction, null);
  const [recordState, recordAction, recording] = useActionState(recordPaymentAction, null);
  const [releaseState, releaseAction, releasing] = useActionState(releaseAttemptAction, null);

  return (
    <div className={styles.actions}>
      {canReconcile && (
        <form action={reconcileAction} className={styles.inlineForm}>
          <input type="hidden" name="attemptId" value={attemptId} />
          <Button type="submit" variant="secondary" size="compact" disabled={reconciling}>
            {reconciling ? "בודק…" : "בדיקת התאמה (קריאה בלבד)"}
          </Button>
          <Message state={reconcileState} />
        </form>
      )}

      {canRecordPayment && (
        <details className={styles.details}>
          <summary>רישום תשלום שנמצא</summary>
          <form action={recordAction} className={styles.form}>
            <input type="hidden" name="attemptId" value={attemptId} />
            <p className={styles.hint}>התשלום נרשם רק עם הוכחה: התאמה שמצאה אותו, או בדיקה שלכם ב-SUMIT. אין חידוש תקופה והכרה בהכנסה בלי זה.</p>
            <label className={styles.field}>
              הערה (מה ראיתם ולמה, לפחות 10 תווים)
              <textarea name="note" required minLength={10} rows={3} />
            </label>
            <label className={styles.check}>
              <input type="checkbox" name="manualEvidence" /> בדקתי ב-SUMIT (אין התאמה שמצאה את התשלום)
            </label>
            <label className={styles.field}>
              מזהה התשלום ב-SUMIT (באישור ידני בלבד; גם בהערה, לפחות 30 תווים)
              <input name="manualPaymentId" inputMode="numeric" autoComplete="off" />
            </label>
            <Button type="submit" variant="accent" size="compact" disabled={recording}>
              {recording ? "רושם…" : "רישום התשלום"}
            </Button>
            <Message state={recordState} />
          </form>
        </details>
      )}

      <details className={styles.details}>
        <summary>אישור שלא חויב (שחרור)</summary>
        <form action={releaseAction} className={styles.form}>
          <input type="hidden" name="attemptId" value={attemptId} />
          <p className={styles.hint}>אשרו רק אחרי שבדקתם ב-SUMIT שאין תשלום. השחרור אינו ניסיון חוזר, אבל הריצה הבאה עשויה לחייב שוב.</p>
          <label className={styles.field}>
            הערה (מה בדקתם, לפחות 10 תווים)
            <textarea name="note" required minLength={10} rows={3} />
          </label>
          <Button type="submit" variant="secondary" size="compact" disabled={releasing}>
            {releasing ? "משחרר…" : "אישור שלא חויב"}
          </Button>
          <Message state={releaseState} />
        </form>
      </details>
    </div>
  );
}
