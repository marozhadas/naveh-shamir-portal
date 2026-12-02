import type { Metadata } from "next";
import { ConnectedHeader } from "@/editor/connected/ConnectedHeader";
import { Footer } from "@/components/layout/Footer";
import { defaultFooterSettings } from "@/editor/config/editor-defaults";
import { staticPageMetadata } from "@/lib/seo/site-metadata";
import { PrivacyContent } from "@/components/legal/PrivacyContent/PrivacyContent";
import { LEGAL_PAGES_UPDATED } from "@/data/privacy-policy";
import styles from "../legal-page.module.css";

export const metadata: Metadata = staticPageMetadata({
  title: "מדיניות פרטיות | נווה שמיר - הפורטל של השכונה",
  description: "מדיניות הפרטיות של פורטל נווה שמיר: איזה מידע נאסף באתר, כיצד נעשה בו שימוש, כמה זמן הוא נשמר וכיצד אפשר לפנות אלינו.",
  path: "/privacy",
});

export default function PrivacyPage() {
  return (
    <>
      <a href="#main-content" className="skip-link">
        דלגו לתוכן הראשי
      </a>
      <ConnectedHeader />
      <main id="main-content">
        <div className={styles.container}>
          <h1 className={styles.title}>מדיניות פרטיות</h1>
          <p className={styles.updated}>עודכן לאחרונה: {LEGAL_PAGES_UPDATED}</p>

          <div className={styles.prose}>
            <PrivacyContent />
          </div>
        </div>
      </main>
      <Footer settings={defaultFooterSettings} />
    </>
  );
}
