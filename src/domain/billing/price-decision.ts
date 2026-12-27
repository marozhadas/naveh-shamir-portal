/**
 * Which price (if any) a billing period is charged at. Pure.
 *
 * Owner-approved policy:
 *  - every amount is FINAL and includes VAT (the amount here is exactly what the customer pays, `VATIncluded = true`);
 *  - the launch price is valid for one year from the join date (`launch_price_ends_at`); a period that STARTS before that moment is
 *    charged the launch price IN FULL, even when it ends after it (no proration, no re-pricing in the middle of a paid period);
 *  - the price after the launch year is NOT defined: a period that starts on / after the end is NOT charged - not at the old price
 *    (that would silently extend the promotion) and not at an invented one. It is an OUR-side hold, never the customer's failure;
 *  - a snapshot that is no longer a launch price (written by an explicit, approved price transition) is charged as stored.
 */

export type PriceSnapshotInput = {
  /** Whole shekels, or with agorot; the final, VAT-included price of one period. */
  amountIls: number | null;
  priceVersion: string | null;
  isLaunchPrice: boolean | null;
};

export type PriceDecision =
  | { kind: "charge"; amountAgorot: number; isLaunchPrice: boolean; priceVersion: string }
  /** Our hold: nothing is charged, nothing is the customer's fault, the business stays as it is, an admin is alerted. */
  | { kind: "hold"; reason: "price-not-defined" }
  | { kind: "attention"; reason: "no-price-snapshot" | "invalid-price" | "launch-end-missing" | "amount-above-cap" };

export function agorotFromIls(amountIls: number): number | null {
  if (typeof amountIls !== "number" || !Number.isFinite(amountIls) || amountIls <= 0) return null;
  const agorot = Math.round(amountIls * 100);
  return Math.abs(agorot - amountIls * 100) < 1e-6 && Number.isSafeInteger(agorot) ? agorot : null;
}

export function decideChargePrice(input: { snapshot: PriceSnapshotInput; launchPriceEndsAt: Date | null; periodStart: Date; maxChargeAgorot: number }): PriceDecision {
  const { snapshot, launchPriceEndsAt, periodStart, maxChargeAgorot } = input;
  if (snapshot.amountIls === null || snapshot.priceVersion === null || snapshot.isLaunchPrice === null) return { kind: "attention", reason: "no-price-snapshot" };
  const amountAgorot = agorotFromIls(snapshot.amountIls);
  if (amountAgorot === null) return { kind: "attention", reason: "invalid-price" };

  if (snapshot.isLaunchPrice) {
    if (!launchPriceEndsAt || Number.isNaN(launchPriceEndsAt.getTime())) return { kind: "attention", reason: "launch-end-missing" };
    if (periodStart.getTime() >= launchPriceEndsAt.getTime()) return { kind: "hold", reason: "price-not-defined" };
  }
  if (amountAgorot > maxChargeAgorot) return { kind: "attention", reason: "amount-above-cap" };
  return { kind: "charge", amountAgorot, isLaunchPrice: snapshot.isLaunchPrice, priceVersion: snapshot.priceVersion };
}
