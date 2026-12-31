"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { setBusinessFeaturedAction } from "./pilot-actions";
import styles from "./businesses-list.module.css";

/** The admin's manual "show in the homepage picks" mark. */
export function FeaturedCheckbox({ businessId, checked }: { businessId: string; checked: boolean }) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);

  function handleChange(next: boolean) {
    setError(null);
    startTransition(async () => {
      const result = await setBusinessFeaturedAction(businessId, next);
      if (result.ok) router.refresh();
      else setError(result.message);
    });
  }

  return (
    <div className={styles.toggle}>
      <label className={styles.toggleLabel}>
        <input type="checkbox" checked={checked} disabled={isPending} onChange={(event) => handleChange(event.target.checked)} />
        בנבחרים בעמוד הבית
      </label>
      {isPending && <span role="status" className={styles.toggleMessage}>שומר…</span>}
      {error && <span role="alert" className={`${styles.toggleMessage} ${styles.toggleError}`}>{error}</span>}
    </div>
  );
}
