import type { Metadata } from "next";
import { ConnectedHeader } from "@/editor/connected/ConnectedHeader";
import { Footer } from "@/components/layout/Footer";
import { defaultFooterSettings } from "@/editor/config/editor-defaults";
import { staticPageMetadata } from "@/lib/seo/site-metadata";
import { TermsContent } from "@/components/legal/TermsContent/TermsContent";
import { LEGAL_PAGES_UPDATED } from "@/data/privacy-policy";
import styles from "../legal-page.module.css";

export const metadata: Metadata = staticPageMetadata({
  title: "תנאי שימוש | נווה שמיר - הפורטל של השכונה",
  description: "תנאי השימוש של פורטל נווה שמיר: כללי השימוש באתר, הרשמת עסקים, מסלולים ומחירים, תקופת ניסיון, חיוב וביטול.",
  path: "/terms",
});

export default function TermsPage() {
  return (
    <>
      <a href="#main-content" className="skip-link">
        דלגו לתוכן הראשי
      </a>
      <ConnectedHeader />
      <main id="main-content">
        <div className={styles.container}>
          <h1 className={styles.title}>תנאי שימוש</h1>
          <p className={styles.updated}>עודכן לאחרונה: {LEGAL_PAGES_UPDATED}</p>

          <div className={styles.prose}>
            <TermsContent />

            <p className={styles.notice}>
              זהו נוסח כללי לצורך הפעלת האתר בשלב זה, ואינו מהווה ייעוץ משפטי. מומלץ להחליפו בנוסח שנבדק על ידי עורך
              דין לפני שימוש מסחרי מלא.
            </p>
          </div>
        </div>
      </main>
      <Footer settings={defaultFooterSettings} />
    </>
  );
}
