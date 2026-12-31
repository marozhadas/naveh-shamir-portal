import styles from "./TrialProgressBar.module.css";

type TrialProgressBarProps = {
  daysRemaining: number;
  /** The length of THIS trial (14 standard, 60 pilot) - from the subscription's own snapshot. */
  totalDays: number;
};

/** The bar shows what is left of the trial: full on the first day, empty at its end. */
export function TrialProgressBar({ daysRemaining, totalDays }: TrialProgressBarProps) {
  const remaining = Math.min(totalDays, Math.max(0, daysRemaining));
  const percent = Math.round((remaining / totalDays) * 100);
  const label = `נותרו ${remaining} מתוך ${totalDays} ימי ניסיון`;

  return (
    <div className={styles.wrap}>
      <span className={styles.label}>{label}</span>
      <div className={styles.track} role="progressbar" aria-valuenow={remaining} aria-valuemin={0} aria-valuemax={totalDays} aria-label={label}>
        <div className={styles.fill} style={{ width: `${percent}%` }} />
      </div>
    </div>
  );
}
