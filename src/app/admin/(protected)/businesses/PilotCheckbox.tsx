"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { setBusinessPilotAction } from "./pilot-actions";
import styles from "./businesses-list.module.css";

/** The manual "in the pilot" mark: a pilot business gets two months free instead of 14 days. */
export function PilotCheckbox({ businessId, businessName, checked }: { businessId: string; businessName: string; checked: boolean }) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  function handleChange(next: boolean) {
    if (!next && !window.confirm(`להוציא את ${businessName} מהפיילוט? תקופת הניסיון תחזור ל-14 ימים מיום ההרשמה.`)) return;
    setMessage(null);
    startTransition(async () => {
      const result = await setBusinessPilotAction(businessId, next);
      setMessage({ ok: result.ok, text: result.message });
      if (result.ok) router.refresh();
    });
  }

  return (
    <div className={styles.toggle}>
      <label className={styles.toggleLabel}>
        <input type="checkbox" checked={checked} disabled={isPending} onChange={(event) => handleChange(event.target.checked)} />
        בפיילוט (חודשיים מתנה)
      </label>
      {isPending && <span role="status" className={styles.toggleMessage}>שומר…</span>}
      {message && (
        <span role={message.ok ? "status" : "alert"} className={`${styles.toggleMessage} ${message.ok ? "" : styles.toggleError}`}>
          {message.text}
        </span>
      )}
    </div>
  );
}
