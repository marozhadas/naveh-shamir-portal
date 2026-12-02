"use client";

import { useEffect, useState } from "react";
import type { CSSProperties } from "react";
import Image from "next/image";
import Link from "next/link";
import { HERO_SHORTCUTS } from "@/data/hero-shortcuts";
import { SiteTourButton } from "@/components/home/SiteTour/SiteTour";
import type { HeroEditorSettings } from "@/editor/schemas/hero.schema";
import type { HeroGalleryImage } from "@/types/hero-gallery";
import styles from "./HeroSection.module.css";

/** Hero's own "content column width" scale — distinct from the shared section ContainerWidthToken. */
const MAX_CONTENT_WIDTH_PX: Record<HeroEditorSettings["layout"]["maxContentWidth"], string> = {
  sm: "600px",
  md: "760px",
  lg: "920px",
};

/** The original hero photo — always the first slide, followed by whatever gallery images were uploaded via the editor. */
const DEFAULT_BACKGROUND: HeroGalleryImage = { id: "default", url: "/images/hero-background.jpg", alt: "", order: 0 };

const ROTATE_INTERVAL_MS = 3000;

/** The family cut-outs fade between each other on their own, slower clock than the background photos. */
const FAMILY_ROTATE_INTERVAL_MS = 7000;

/**
 * Family cut-outs, each pre-cropped at the waist with a transparent background. `widthPercent` scales each one inside
 * the family frame so the two photos stand at about the same height despite different proportions.
 */
const FAMILY_PHOTOS = [
  { src: "/images/hero-family.webp", width: 828, height: 797, widthPercent: 100 },
  { src: "/images/hero-family-2.webp", width: 1024, height: 1066, widthPercent: 93 },
  { src: "/images/hero-family-3.webp", width: 1024, height: 971, widthPercent: 100 },
] as const;

/**
 * The hero copy is fixed to the Figma design ("Frame 4"): the site name as the big headline, the tagline under it and a
 * yellow "tour" button. It intentionally no longer reads the editor's hero title/description, which held different text.
 */
const HERO_TITLE = "נווה שמיר";
const HERO_TAGLINE = "הפורטל של השכונה";
const HERO_CTA_LABEL = "תקח אותי לסיור באתר";

/**
 * True while the page is scrolled to (almost) the very top. The family photo then sits in front of the sticky header,
 * so the heads are never cut by it; once the visitor scrolls, the header goes back on top.
 */
function useIsAtTop(): boolean {
  const [atTop, setAtTop] = useState(true);

  useEffect(() => {
    const onScroll = () => setAtTop(window.scrollY < 10);
    const frame = window.requestAnimationFrame(onScroll);
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener("scroll", onScroll);
    };
  }, []);

  return atTop;
}

function useRotatingIndex(count: number, intervalMs: number = ROTATE_INTERVAL_MS): number {
  const [index, setIndex] = useState(0);

  useEffect(() => {
    if (count < 2) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

    const timer = window.setInterval(() => {
      setIndex((current) => (current + 1) % count);
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [count, intervalMs]);

  // The image set itself can change (an admin adds/removes one) — clamp instead of going out of bounds.
  return index % count;
}

type HeroSectionProps = {
  settings: HeroEditorSettings;
  /** Live, shared background images uploaded via the floating editor (spec: must show for every visitor, not just the editing admin). They rotate after the static default photo. */
  galleryImages?: HeroGalleryImage[];
};

/**
 * Figma hero: a rounded light-blue card over the (washed-out, rotating) neighbourhood photos, the family cut-out on the
 * left rising above the card's top edge, "נווה שמיר / הפורטל של השכונה" on the right with a yellow button that starts the guided site tour, and a
 * plain row of outline shortcut icons underneath.
 */
export function HeroSection({ settings, galleryImages }: HeroSectionProps) {
  const images = [DEFAULT_BACKGROUND, ...(galleryImages ?? [])];
  const activeIndex = useRotatingIndex(images.length);
  const activeFamily = useRotatingIndex(FAMILY_PHOTOS.length, FAMILY_ROTATE_INTERVAL_MS);
  const atTop = useIsAtTop();

  const heroStyle = { "--hero-max-content-width": MAX_CONTENT_WIDTH_PX[settings.layout.maxContentWidth] } as CSSProperties;

  return (
    <section id="top" className={styles.hero} style={heroStyle}>
      <div className={styles.stage}>
        <div className={styles.backgroundLayer} aria-hidden="true">
          {images.map((image, index) => (
            <div
              key={image.id}
              className={styles.backgroundImage}
              style={{ backgroundImage: `url("${image.url}")`, opacity: index === activeIndex ? 1 : 0 }}
            />
          ))}
          <div className={styles.veil} />
        </div>

        {/* The cut-outs are already cropped at the waist: they stand on the card's bottom edge and the heads rise above the top.
            They are stacked in one spot and cross-fade. Served as-is (unoptimized) so they are never re-compressed. */}
        <div className={atTop ? `${styles.familyFrame} ${styles.familyFront}` : styles.familyFrame} aria-hidden="true">
          {FAMILY_PHOTOS.map((photo, index) => (
            <Image
              key={photo.src}
              src={photo.src}
              alt=""
              width={photo.width}
              height={photo.height}
              priority={index === 0}
              unoptimized
              className={styles.family}
              style={{ width: `${photo.widthPercent}%`, opacity: index === activeFamily ? 1 : 0 }}
            />
          ))}
        </div>

        <div className={styles.content}>
          <h1 className={styles.title}>{HERO_TITLE}</h1>
          <p className={styles.tagline}>{HERO_TAGLINE}</p>
          <SiteTourButton className={styles.cta}>{HERO_CTA_LABEL}</SiteTourButton>
        </div>
      </div>

      <nav id="explore" aria-label="קישורים מהירים" className={styles.shortcuts}>
        <ul className={styles.shortcutList}>
          {HERO_SHORTCUTS.map((shortcut) => {
            const Icon = shortcut.icon;
            return (
              <li key={shortcut.id}>
                <Link href={shortcut.href} className={styles.shortcut}>
                  <Icon size={40} strokeWidth={1.6} aria-hidden="true" className={styles.shortcutIcon} />
                  <span className={styles.shortcutLabel}>{shortcut.label}</span>
                </Link>
              </li>
            );
          })}
        </ul>
      </nav>
    </section>
  );
}
