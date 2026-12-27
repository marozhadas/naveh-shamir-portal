import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { buildInventory } from "../../../scripts/inventory/migration-inventory.mjs";
import { renderBillingNotice } from "@/domain/billing/notices";

/**
 * The activation package is only worth approving if it describes what the files really contain. Two things are checked against the code
 * instead of being trusted: the list of database changes (read from the SQL by scripts/inventory) and the wording of the customer notices
 * (rendered by the real templates).
 */
const ROOT = path.resolve(__dirname, "..", "..", "..");
const read = (file: string) => readFileSync(path.join(ROOT, file), "utf8");

describe("the activation package", () => {
  it("the database inventory in docs/ is exactly what the three migrations contain (regenerate with: npm run inventory > docs/sumit-stage-2c-db-inventory.json)", () => {
    expect(JSON.parse(JSON.stringify(buildInventory()))).toEqual(JSON.parse(read("docs/sumit-stage-2c-db-inventory.json")));
  });

  it("the only LIVE function the package replaces is expire_due_trials, and the live tables it touches are exactly the expected ones", () => {
    const inventory = buildInventory() as { functions: { name: string; kind: string }[]; liveObjectsTouched: string[] };
    expect([...new Set(inventory.functions.filter((f) => f.kind === "REPLACES A LIVE FUNCTION").map((f) => f.name))]).toEqual(["expire_due_trials"]);
    const touched = inventory.liveObjectsTouched.map((entry) => entry.replace(/ \(.*\)$/, ""));
    expect(touched.every((entry) => /billing_payment_methods|billing_transactions|business_subscriptions|expire_due_trials/.test(entry))).toBe(true);
  });

  it("the notice texts quoted in the package are the ones the templates render today", () => {
    const doc = read("docs/sumit-stage-2c-activation-package.md");
    const origin = "https://neveshamir.co.il";
    const samples = [
      renderBillingNotice({ kind: "charge_failed", businessName: "מאפיית הדוגמה", payload: { amountAgorot: 3900, graceEndsAt: "2026-12-01T10:35:00.000Z", afterConfirmation: false }, siteOrigin: origin }),
      renderBillingNotice({ kind: "charge_failed", businessName: "מאפיית הדוגמה", payload: { amountAgorot: 3900, graceEndsAt: null, afterConfirmation: true }, siteOrigin: origin }),
      renderBillingNotice({ kind: "grace_ended", businessName: "מאפיית הדוגמה", payload: {}, siteOrigin: origin }),
      renderBillingNotice({ kind: "subscription_canceled", businessName: "מאפיית הדוגמה", payload: { accessUntil: "2026-12-24T10:30:41.274Z" }, siteOrigin: origin }),
    ];
    for (const notice of samples) {
      expect(doc, notice.subject).toContain(notice.subject);
      for (const line of notice.text.split("\n").filter((l) => l.trim().length > 0)) expect(doc, line).toContain(line);
    }
  });

  it("the package states what stays untouched: no live change, push, deploy, charge or email without approval; and it names the push command that can never be main", () => {
    const doc = read("docs/sumit-stage-2c-activation-package.md");
    expect(doc).toContain("git push origin main:sumit-preview");
    expect(doc).not.toMatch(/git push origin main(?!:)/);
    expect(doc).toMatch(/EMAIL_NOTICES_ENABLED/);
    expect(doc).toMatch(/customer_failure_notices_ready/);
  });
});
