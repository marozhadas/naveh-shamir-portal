import Link from "next/link";
import { Newspaper } from "lucide-react";
import type { EventCardContentSettings } from "@/editor/schemas/events.schema";
import type { CommunityNewsRow } from "@/types/community-news";
import { NewsSlider } from "./NewsSlider";
import styles from "./CommunityPulseSection.module.css";

type CommunityPulseSectionProps = {
  /**
   * Still passed by ConnectedUpcomingEvents, but no longer shown here: the Figma design (Frame 4) puts the
   * news card next to an updates board in this spot, with no events list. Events stay on /events.
   */
  events?: EventCardContentSettings[];
  /** Latest published articles, newest first (up to HOMEPAGE_NEWS_COUNT) — the full archive lives on /news. */
  newsItems: CommunityNewsRow[];
  eventsHref?: string;
  eventsButtonLabel?: string;
};

const DATE_FORMATTER = new Intl.DateTimeFormat("he-IL", { day: "2-digit", month: "2-digit", year: "numeric", timeZone: "Asia/Jerusalem" });

/** "02.12.2026", as in the Figma updates board. */
function formatBoardDate(isoTimestamp: string): string {
  return DATE_FORMATTER.format(new Date(isoTimestamp)).replace(/\//g, ".");
}

/**
 * Figma layout: a big image card on the right that fades between the latest articles (subtle arrows to move between
 * them), and a "לוח עדכונים" panel on the left listing the articles after the newest as short text items (title,
 * publish date, excerpt), each linking to the full article.
 */
export function CommunityPulseSection({ newsItems }: CommunityPulseSectionProps) {
  const [featured, ...rest] = newsItems;

  return (
    <section id="updates" className={styles.section} aria-labelledby="updates-heading">
      <h2 id="updates-heading" className="sr-only">
        חדשות ועדכונים מהשכונה
      </h2>
      <div className={styles.layout}>
        <div className={styles.newsColumn}>
          {featured ? (
            <NewsSlider items={newsItems} />
          ) : (
            <div className={styles.emptyState} role="status">
              <Newspaper size={28} strokeWidth={1.5} aria-hidden="true" />
              <p>אין כרגע חדשות להצגה</p>
            </div>
          )}
        </div>

        <aside className={styles.board} aria-labelledby="board-heading">
          <h3 id="board-heading" className={styles.boardTitle}>
            לוח עדכונים
          </h3>
          {rest.length > 0 ? (
            <ul className={styles.boardList}>
              {rest.map((article) => (
                <li key={article.id}>
                  <Link href={`/news/${article.slug}`} className={styles.boardItem}>
                    <span className={styles.boardItemTitle}>{article.title}</span>
                    <span className={styles.boardItemText}>
                      {article.published_at && <>תאריך פרסום: {formatBoardDate(article.published_at)} | </>}
                      {article.excerpt}
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          ) : (
            <p className={styles.boardEmpty}>אין כרגע עדכונים נוספים.</p>
          )}
          <Link href="/news" className={styles.boardMore}>
            לכל העדכונים
          </Link>
        </aside>
      </div>
    </section>
  );
}
