import Link from "next/link";
import styles from "./CommunityStatsBand.module.css";

export type CommunityStat = {
  id: string;
  value: number;
  label: string;
  href: string;
};

type CommunityStatsBandProps = {
  /** Real counts only (computed in page.tsx). Zero / unknown values are filtered out before render. */
  stats: CommunityStat[];
};

/**
 * 2027 redesign: a slanted ink band with big live numbers ("the neighbourhood in numbers"), a giant ghost
 * word behind it and brand triangles — the counter strip idea from the reference site, fed by real data.
 * Renders nothing when there is no number to show.
 */
export function CommunityStatsBand({ stats }: CommunityStatsBandProps) {
  const visible = stats.filter((stat) => stat.value > 0);
  if (visible.length === 0) return null;

  return (
    <section id="numbers" className={styles.band} aria-labelledby="stats-heading">
      <div className={styles.decor} aria-hidden="true">
        <span className={styles.ghost}>השכונה שלנו</span>
        <span className={`${styles.tri} ${styles.triLime}`} />
        <span className={`${styles.tri} ${styles.triYellow}`} />
      </div>
      <div className={`${styles.inner} reveal`}>
        <div className={styles.intro}>
          <h2 id="stats-heading" className={styles.heading}>
            נווה שמיר <span className={styles.headingAccent}>במספרים</span>
          </h2>
          <p className={styles.sub}>מה שקורה בשכונה עכשיו, בזמן אמת מהפורטל.</p>
        </div>
        <ul className={styles.list}>
          {visible.map((stat) => (
            <li key={stat.id}>
              <Link href={stat.href} className={styles.stat}>
                <span className={styles.value}>{stat.value.toLocaleString("he-IL")}</span>
                <span className={styles.label}>{stat.label}</span>
              </Link>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
