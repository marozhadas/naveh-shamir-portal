import { GoogleSignInButton } from "@/components/auth/GoogleSignInButton";
import loginStyles from "@/app/business/owner/login/login.module.css";
import styles from "./OwnerAuthGate.module.css";

type OwnerAuthGateProps = {
  planName: string;
  billingIntervalLabel: string;
  /** Same-site path that brings the visitor back here (plan + billing interval included) once signed in. */
  returnTo: string;
};

/**
 * Shown INSTEAD of the Plus/Premium registration wizard while nobody is signed in — the wizard
 * itself is never mounted, so no half-filled form can be lost to the OAuth redirect. Every method
 * here round-trips `returnTo` through the existing /auth/callback?next= / hidden-`next` support.
 */
export function OwnerAuthGate({ planName, billingIntervalLabel, returnTo }: OwnerAuthGateProps) {
  return (
    <section className={styles.gate} aria-labelledby="owner-auth-gate-title">
      <h2 id="owner-auth-gate-title" className={styles.title}>
        כדי להמשיך להרשמה, יש להתחבר או ליצור חשבון
      </h2>
      <p className={styles.description}>
        החשבון יאפשר לכם לנהל את העסק באזור האישי. אחרי ההתחברות תחזרו אוטומטית להרשמה לחבילת {planName} ({billingIntervalLabel}).
      </p>

      <GoogleSignInButton next={returnTo} />

      <p className={loginStyles.footerRow}>אין צורך בסיסמה: נכנסים ונרשמים עם חשבון Google.</p>
    </section>
  );
}
