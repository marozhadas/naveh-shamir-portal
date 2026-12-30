import type { Metadata } from "next";
import { ConnectedHeader } from "@/editor/connected/ConnectedHeader";
import { Footer } from "@/components/layout/Footer";
import { defaultFooterSettings } from "@/editor/config/editor-defaults";
import { GoogleSignInButton } from "@/components/auth/GoogleSignInButton";
import { safeReturnPath } from "@/utils/safe-return-path";
import styles from "../login/login.module.css";

export const metadata: Metadata = { title: "יצירת חשבון בעל/ת עסק | נווה שמיר", robots: { index: false, follow: false } };

type OwnerSignupPageProps = { searchParams: Promise<{ next?: string }> };

export default async function OwnerSignupPage({ searchParams }: OwnerSignupPageProps) {
  const { next } = await searchParams;
  const returnTo = safeReturnPath(next) ?? undefined;
  return (
    <>
      <a href="#main-content" className="skip-link">
        דלגו לתוכן הראשי
      </a>
      <ConnectedHeader />
      <main id="main-content">
        <div className={styles.container}>
          <h1 className={styles.title}>יצירת חשבון</h1>
          <p className={styles.description}>יוצרים חשבון בעל/ת עסק כדי לנהל את העמוד שלכם באתר.</p>
          <GoogleSignInButton next={returnTo} />
          <p className={styles.footerRow}>אין צורך בסיסמה: נרשמים ונכנסים עם חשבון Google.</p>
        </div>
      </main>
      <Footer settings={defaultFooterSettings} />
    </>
  );
}
