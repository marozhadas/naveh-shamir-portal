"use client";

import { useActionState } from "react";
import { Button } from "@/components/ui/Button";
import { markFollowupHandledAction, type FollowupActionState } from "./actions";
import styles from "../billing/billing.module.css";

export function HandledForm({ registrationId }: { registrationId: string }) {
  const [state, action, pending] = useActionState<FollowupActionState, FormData>(markFollowupHandledAction, null);
  if (state?.ok) return <p className={styles.success} role="status">{state.message}</p>;
  return (
    <form action={action} className={styles.form}>
      <input type="hidden" name="registrationId" value={registrationId} />
      <label className={styles.field}>
        הערה (לא חובה)
        <textarea name="note" rows={2} maxLength={500} />
      </label>
      <Button type="submit" variant="secondary" size="compact" disabled={pending}>
        {pending ? "שומר…" : "טופל"}
      </Button>
      {state && !state.ok && (
        <p className={styles.error} role="alert">
          {state.message}
        </p>
      )}
    </form>
  );
}
