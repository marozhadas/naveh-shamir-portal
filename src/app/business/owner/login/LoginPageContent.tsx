"use client";

import { GoogleSignInButton } from "@/components/auth/GoogleSignInButton";
import styles from "./login.module.css";

/**
 * Google is the only way in: one button, no password to forget. (The older password and magic-link
 * forms are no longer offered; their server actions stay in place but nothing renders them.)
 */
export function LoginPageContent({ next }: { next?: string }) {
  return (
    <>
      <GoogleSignInButton next={next} />
      <p className={styles.footerRow}>אין צורך בסיסמה: נכנסים ונרשמים עם חשבון Google.</p>
    </>
  );
}
