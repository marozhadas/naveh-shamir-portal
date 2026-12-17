"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import styles from "./SiteTour.module.css";

type TourStep = {
  /** CSS selectors, tried in order; the first one that matches a visible element is highlighted. */
  targets: string[];
  title: string;
  text: string;
};

/** The homepage tour, top to bottom. A step whose section is missing or hidden (e.g. desktop-only on a phone) is skipped. */
const HOME_TOUR_STEPS: TourStep[] = [
  { targets: ["header nav", "header"], title: "התפריט הראשי", text: "מכאן מגיעים לכל עמוד בפורטל, מכל מקום באתר." },
  { targets: ["#explore"], title: "קיצורי דרך", text: "חמשת האזורים המרכזיים של הפורטל. לחיצה על אייקון מעבירה ישר לעמוד." },
  { targets: ["#updates"], title: "חדשות ועדכונים", text: "הכתבות האחרונות מתחלפות בכרטיס הגדול, ולצידן לוח העדכונים של השכונה." },
  { targets: ["#businesses"], title: "העסקים של השכונה", text: "עסקים מקומיים שכדאי להכיר. מתקשרים או שולחים וואטסאפ ישר מהכרטיס." },
  { targets: ["#whatsapp"], title: "קבוצת השכונה", text: "מצטרפים לקבוצת הוואטסאפ ומקבלים עדכונים בזמן אמת." },
  { targets: ["#numbers"], title: "נווה שמיר במספרים", text: "כמה עסקים, מודעות וקבוצות יש עכשיו בפורטל." },
  { targets: ["#marketplace"], title: "יד שניה", text: "קונים, מוכרים ומוסרים חפצים בין שכנים." },
  { targets: ["#essential-numbers-teaser"], title: "מספרים חיוניים", text: "מוקדים, מוסדות ושירותים בשכונה, בלחיצה אחת." },
  { targets: ["#whatsapp-groups-teaser"], title: "קבוצות שכונתיות", text: "כל קבוצות הוואטסאפ של השכונה, לפי נושא." },
  { targets: ['[data-tour="add-business"]'], title: "יש לכם עסק?", text: "הוסיפו אותו לפורטל, כדי שהשכנים ימצאו אתכם." },
];

const SPOT_PADDING = 10;
const GAP = 14;
const EDGE = 12;
const MOBILE_QUERY = "(max-width: 640px)";

type ResolvedStep = TourStep & { element: HTMLElement };

type Box = { top: number; left: number; width: number; height: number };

function isVisible(element: HTMLElement): boolean {
  const rect = element.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

function resolveSteps(): ResolvedStep[] {
  const resolved: ResolvedStep[] = [];
  for (const step of HOME_TOUR_STEPS) {
    for (const selector of step.targets) {
      const element = document.querySelector<HTMLElement>(selector);
      if (element && isVisible(element)) {
        resolved.push({ ...step, element });
        break;
      }
    }
  }
  return resolved;
}

function prefersReducedMotion(): boolean {
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function sameBox(a: Box | null, b: Box | null): boolean {
  if (!a || !b) return a === b;
  return Math.abs(a.top - b.top) < 0.5 && Math.abs(a.left - b.left) < 0.5 && Math.abs(a.width - b.width) < 0.5 && Math.abs(a.height - b.height) < 0.5;
}

type SiteTourButtonProps = {
  className?: string;
  children: ReactNode;
};

/**
 * "תקח אותי לסיור באתר": opens a step-by-step guide over the homepage. Each step dims the page, cuts a highlighted
 * window around one section (scrolling it into view) and shows a small card with a two-line explanation, "הבא" /
 * "הקודם" and "דלג". Escape or "דלג" ends it and returns focus to this button. Arrow keys move between steps.
 */
export function SiteTourButton({ className, children }: SiteTourButtonProps) {
  const [steps, setSteps] = useState<ResolvedStep[]>([]);
  const [index, setIndex] = useState(0);
  const [spot, setSpot] = useState<Box | null>(null);
  const [tipStyle, setTipStyle] = useState<CSSProperties>({ opacity: 0 });
  const [isMobile, setIsMobile] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const nextRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const textId = useId();

  const open = steps.length > 0;
  const current = open ? steps[Math.min(index, steps.length - 1)] : null;
  const isLast = open && index >= steps.length - 1;

  function start() {
    const resolved = resolveSteps();
    if (resolved.length === 0) return;
    setIsMobile(window.matchMedia(MOBILE_QUERY).matches);
    setIndex(0);
    setSpot(null);
    setTipStyle({ opacity: 0 });
    setSteps(resolved);
  }

  const close = useCallback(() => {
    setSteps([]);
    setSpot(null);
    triggerRef.current?.focus({ preventScroll: true });
  }, []);

  const goTo = useCallback(
    (target: number) => {
      if (target >= steps.length) {
        close();
        return;
      }
      setIndex(Math.max(0, target));
    },
    [steps.length, close],
  );

  // Bring the current section into view and move focus to "הבא" whenever the step changes.
  useEffect(() => {
    if (!current) return;
    const element = current.element;
    const tall = element.offsetHeight > window.innerHeight * 0.6;
    element.scrollIntoView({ behavior: prefersReducedMotion() ? "auto" : "smooth", block: tall ? "start" : "center" });
    nextRef.current?.focus({ preventScroll: true });
  }, [current]);

  // Follow the highlighted section every frame while open: smooth scrolling, resizes and late layout shifts all move it.
  useEffect(() => {
    if (!current) return;
    let frame = 0;
    let lastSpot: Box | null = null;
    let lastTip = "";

    const tick = () => {
      const rect = current.element.getBoundingClientRect();
      const viewportHeight = window.innerHeight;
      const viewportWidth = document.documentElement.clientWidth;
      const top = Math.max(rect.top - SPOT_PADDING, 8);
      const bottom = Math.min(rect.bottom + SPOT_PADDING, viewportHeight - 8);
      const left = Math.max(rect.left - SPOT_PADDING, 8);
      const right = Math.min(rect.right + SPOT_PADDING, viewportWidth - 8);
      const nextSpot: Box = { top, left, width: Math.max(right - left, 0), height: Math.max(bottom - top, 0) };
      if (!sameBox(lastSpot, nextSpot)) {
        lastSpot = nextSpot;
        setSpot(nextSpot);
      }

      const tip = tipRef.current;
      if (tip && !window.matchMedia(MOBILE_QUERY).matches) {
        const tipWidth = tip.offsetWidth;
        const tipHeight = tip.offsetHeight;
        let tipTop: number;
        if (bottom + GAP + tipHeight <= viewportHeight - EDGE) tipTop = bottom + GAP;
        else if (top - GAP - tipHeight >= EDGE) tipTop = top - GAP - tipHeight;
        else tipTop = viewportHeight - tipHeight - 24;
        const centre = rect.left + rect.width / 2;
        const tipLeft = Math.min(Math.max(centre - tipWidth / 2, EDGE + 4), viewportWidth - tipWidth - EDGE - 4);
        const key = `${Math.round(tipTop)}:${Math.round(tipLeft)}`;
        if (key !== lastTip) {
          lastTip = key;
          setTipStyle({ top: tipTop, left: tipLeft });
        }
      }
      frame = window.requestAnimationFrame(tick);
    };

    frame = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(frame);
  }, [current]);

  // Keyboard: Escape ends the tour; in RTL the left arrow goes forward and the right arrow goes back.
  useEffect(() => {
    if (!open) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault();
        close();
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        goTo(index + 1);
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        goTo(index - 1);
      }
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open, index, goTo, close]);

  return (
    <>
      <button type="button" ref={triggerRef} className={className} onClick={start} aria-haspopup="dialog">
        {children}
      </button>

      {current &&
        createPortal(
          <div className={styles.layer}>
            {spot && (
              <div
                className={styles.spot}
                style={{ top: spot.top, left: spot.left, width: spot.width, height: spot.height }}
                aria-hidden="true"
              />
            )}
            <div
              ref={tipRef}
              className={isMobile ? `${styles.tip} ${styles.tipMobile}` : styles.tip}
              style={isMobile ? undefined : tipStyle}
              role="dialog"
              aria-modal="false"
              aria-labelledby={titleId}
              aria-describedby={textId}
            >
              <div className={styles.tipHead}>
                <span className={styles.counter}>
                  {index + 1} מתוך {steps.length}
                </span>
                <button type="button" className={styles.skip} onClick={close}>
                  דלג
                  <X size={15} strokeWidth={2.25} aria-hidden="true" />
                </button>
              </div>
              <h2 id={titleId} className={styles.title}>
                {current.title}
              </h2>
              <p id={textId} className={styles.text} aria-live="polite">
                {current.text}
              </p>
              <div className={styles.progress} aria-hidden="true">
                {steps.map((step, i) => (
                  <span key={step.title} className={i <= index ? `${styles.bar} ${styles.barDone}` : styles.bar} />
                ))}
              </div>
              <div className={styles.actions}>
                {index > 0 && (
                  <button type="button" className={styles.back} onClick={() => goTo(index - 1)}>
                    הקודם
                  </button>
                )}
                <button type="button" ref={nextRef} className={styles.next} onClick={() => goTo(index + 1)}>
                  {isLast ? "סיום" : "הבא"}
                </button>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
