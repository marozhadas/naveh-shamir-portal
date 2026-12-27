import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { PaymentProviderError, type PaymentProvider } from "@/domain/payments/payment-provider";
import { MAX_CHARGE_AGOROT, createSumitPaymentProvider } from "./sumit-payment-provider";

const TOKEN = "11111111-2222-3333-4444-555555555555";
const KEYS = ["SUMIT_COMPANY_ID", "SUMIT_API_KEY", "SUMIT_API_PUBLIC_KEY", "SUMIT_ENVIRONMENT", "SUMIT_TEST_COMPANY_ID", "SUMIT_ALLOW_PRODUCTION", "SUMIT_DRY_RUN"] as const;
const fetchMock = vi.fn();

function configure(dryRun?: string) {
  process.env.SUMIT_COMPANY_ID = "123456";
  process.env.SUMIT_API_KEY = "secret-api-key-for-tests";
  process.env.SUMIT_API_PUBLIC_KEY = "public-key-for-tests";
  process.env.SUMIT_ENVIRONMENT = "test";
  process.env.SUMIT_TEST_COMPANY_ID = "123456"; // the approved test organization = the configured one
  if (dryRun !== undefined) process.env.SUMIT_DRY_RUN = dryRun;
}
const reply = (body: unknown) => fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } }));
const ok = (data: unknown) => reply({ Status: 0, Data: data });
const paths = () => fetchMock.mock.calls.map(([url]) => String(url).replace("https://api.sumit.co.il", ""));
const bodyOf = (index: number) => JSON.parse(String((fetchMock.mock.calls[index][1] as RequestInit).body)) as Record<string, unknown>;

const charge = { customerId: "77", amountAgorot: 3900, description: "Plus - Naveh Shamir", uniqueKey: "sumit:sub-1:2026-11-20:1", vatIncluded: true };

let provider: PaymentProvider;
beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  configure();
  provider = createSumitPaymentProvider();
});
afterEach(() => {
  vi.unstubAllGlobals();
  for (const key of KEYS) delete process.env[key];
});

describe("the domain interface", () => {
  it("is a SUMIT provider exposing exactly six operations (five plus a read-only list) - no recurring", () => {
    expect(provider.id).toBe("sumit");
    expect(Object.keys(provider).filter((key) => typeof provider[key as keyof PaymentProvider] === "function").sort()).toEqual(["charge", "getPayment", "getPaymentMethod", "listPayments", "removePaymentMethod", "savePaymentMethod"]);
  });

  it("reports the dry run from the configuration (ON by default)", () => {
    expect(provider.dryRun).toBe(true);
    configure("false");
    expect(provider.dryRun).toBe(false);
  });
});

describe("savePaymentMethod", () => {
  it("creates (or finds) the customer, then attaches the card from the one-time token - and charges nothing", async () => {
    ok({ CustomerID: 77 });
    ok({ CustomerID: 77, PaymentMethod: { ID: 5, CreditCard_CardMask: "458045******4580" } });
    const saved = await provider.savePaymentMethod({ externalCustomerId: "reg-1", customer: { name: "Noa", email: "noa@example.com" }, paymentToken: TOKEN });
    expect(saved).toEqual({ customerId: "77", paymentMethodId: "5", cardMask: "458045******4580" });
    expect(paths()).toEqual(["/accounting/customers/create/", "/billing/paymentmethods/setforcustomer/"]);
    expect(bodyOf(1).Customer).toEqual({ ID: 77 });
    expect(paths().some((path) => path.includes("charge"))).toBe(false);
  });

  it("if saving the card fails, the error reaches the caller (no half-saved state is reported)", async () => {
    ok({ CustomerID: 77 });
    reply({ Status: 1, UserErrorMessage: "invalid token", Data: null });
    await expect(provider.savePaymentMethod({ externalCustomerId: "reg-1", customer: { name: "Noa" }, paymentToken: TOKEN })).rejects.toMatchObject({ kind: "rejected" });
  });

  it("the result never carries the token or any card detail beyond the mask", async () => {
    ok({ CustomerID: 77 });
    ok({ CustomerID: 77, PaymentMethod: { ID: 5, CreditCard_CardMask: "458045******4580", CreditCard_Token: "perm-xyz-token", CreditCard_Number: "4580458045804580" } });
    const saved = await provider.savePaymentMethod({ externalCustomerId: "reg-1", customer: { name: "Noa" }, paymentToken: TOKEN });
    expect(JSON.stringify(saved)).not.toMatch(/perm-xyz-token|4580458045804580/);
    expect(JSON.stringify(saved)).not.toContain(TOKEN);
  });
});

describe("getPaymentMethod / removePaymentMethod / getPayment", () => {
  it("getPaymentMethod: the saved method, or null when there is none", async () => {
    ok({ PaymentMethod: { ID: 5, CreditCard_CardMask: "458045******4580" } });
    expect(await provider.getPaymentMethod("77")).toEqual({ customerId: "77", paymentMethodId: "5", cardMask: "458045******4580" });
    ok({ PaymentMethod: null });
    expect(await provider.getPaymentMethod("77")).toBeNull();
  });

  it("removePaymentMethod calls the remove endpoint", async () => {
    ok({});
    await provider.removePaymentMethod("77");
    expect(paths()).toEqual(["/billing/paymentmethods/remove/"]);
  });

  it("getPayment is a READ-BACK: a valid payment is only 'unconfirmed' (mode unknown) - never 'succeeded' - whatever the dry-run setting is NOW", async () => {
    for (const dryRun of [undefined, "true", "false"]) {
      if (dryRun === undefined) delete process.env.SUMIT_DRY_RUN;
      else process.env.SUMIT_DRY_RUN = dryRun;
      ok({ Payment: { ID: 900, ValidPayment: true, Amount: 39, CustomerID: 77 } });
      const result = await provider.getPayment("900");
      expect(result, String(dryRun)).toMatchObject({ paymentId: "900", status: "unconfirmed", mode: "unknown", reportedValid: true, unconfirmedReason: "read-back", requiresReconciliation: true, amountAgorot: 3900, customerId: "77" });
      expect(result.status).not.toBe("succeeded");
    }
  });

  it("getPayment: an explicitly invalid payment is NOT 'failed' - it is an uncertain result that needs reconciliation; a missing or unreadable one THROWS (absence is never inferred)", async () => {
    ok({ Payment: { ID: 901, ValidPayment: false, Amount: 39, StatusDescription: "declined" } });
    expect(await provider.getPayment("901")).toMatchObject({ status: "unconfirmed", mode: "unknown", reportedValid: false, unconfirmedReason: "reported-not-valid", requiresReconciliation: true, providerStatusText: "declined" });
    ok({});
    await expect(provider.getPayment("902")).rejects.toMatchObject({ kind: "invalid-response" });
    ok({ Payment: { ID: 903, Amount: 39 } }); // ValidPayment missing
    await expect(provider.getPayment("903")).rejects.toMatchObject({ kind: "invalid-response" });
    reply({ Status: 1, UserErrorMessage: "not found", Data: null });
    await expect(provider.getPayment("904")).rejects.toMatchObject({ kind: "rejected" });
  });
});

describe("charge", () => {
  it("LIVE: a valid payment is 'succeeded' with the SUMIT payment id and the document link", async () => {
    configure("false");
    ok({ Payment: { ID: 900, ValidPayment: true, Amount: 39, CustomerID: 77 }, DocumentDownloadURL: "https://app.sumit.co.il/d/1" });
    const result = await provider.charge(charge);
    expect(result).toMatchObject({ paymentId: "900", status: "succeeded", mode: "capture", reportedValid: true, unconfirmedReason: null, requiresReconciliation: false, amountAgorot: 3900, documentUrl: "https://app.sumit.co.il/d/1" });
    expect(bodyOf(0).AuthoriseOnly).toBeUndefined();
    expect(bodyOf(0).VATIncluded).toBe(true);
    expect(String(bodyOf(0).DocumentDescription)).toContain(charge.uniqueKey);
  });

  it("DRY RUN: the result is 'authorised' - never 'succeeded' - so nothing can be booked as revenue", async () => {
    ok({ Payment: { ID: 901, ValidPayment: true, Amount: 39 } });
    const result = await provider.charge(charge);
    expect(result).toMatchObject({ status: "authorised", mode: "authorise-only" });
    expect(bodyOf(0)).toMatchObject({ AuthoriseOnly: true, DraftDocument: true });
  });

  it("'succeeded' is claimed ONLY for a request that asked for a real charge: the mode is taken from the request at the moment of the call", async () => {
    // same SUMIT reply, two requests: the dry-run one is never 'succeeded'
    ok({ Payment: { ID: 901, ValidPayment: true, Amount: 39 } });
    expect((await provider.charge(charge)).status).toBe("authorised");
    configure("false");
    ok({ Payment: { ID: 901, ValidPayment: true, Amount: 39 } });
    expect((await provider.charge(charge)).status).toBe("succeeded");
  });

  it("ValidPayment=false is an UNCERTAIN result that requires reconciliation - never 'failed', never revenue, never retried automatically", async () => {
    configure("false");
    ok({ Payment: { ID: 902, ValidPayment: false, Amount: 39, StatusDescription: "card declined" } });
    const result = await provider.charge(charge);
    expect(result).toMatchObject({ paymentId: "902", status: "unconfirmed", mode: "capture", reportedValid: false, unconfirmedReason: "reported-not-valid", requiresReconciliation: true, providerStatusText: "card declined" });
    expect(fetchMock).toHaveBeenCalledTimes(1); // one request, no automatic retry
    expect((result.status as string)).not.toBe("failed");
    // the same in a dry run: an invalid authorisation is not a certain failure either
    delete process.env.SUMIT_DRY_RUN;
    ok({ Payment: { ID: 903, ValidPayment: false, Amount: 39 } });
    expect(await provider.charge(charge)).toMatchObject({ status: "unconfirmed", mode: "authorise-only", requiresReconciliation: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("no input whatsoever produces a 'failed' result: the only statuses are succeeded / authorised / unconfirmed, and only a proven capture is 'succeeded'", async () => {
    const seen = new Set<string>();
    for (const dryRun of [undefined, "false"]) {
      for (const vatIncluded of [true, false]) {
        for (const valid of [true, false]) {
          if (dryRun === undefined) delete process.env.SUMIT_DRY_RUN;
          else process.env.SUMIT_DRY_RUN = dryRun;
          ok({ Payment: { ID: 910, ValidPayment: valid, Amount: vatIncluded ? 39 : 46.02 } });
          const result = await provider.charge({ ...charge, vatIncluded });
          seen.add(result.status);
          expect(result.requiresReconciliation).toBe(result.status === "unconfirmed");
          if (result.status === "succeeded") expect({ dryRun, vatIncluded, valid }).toEqual({ dryRun: "false", vatIncluded: true, valid: true });
        }
      }
    }
    ok({ Payment: { ID: 911, ValidPayment: true, Amount: 39 } });
    seen.add((await provider.getPayment("911")).status);
    expect([...seen].sort()).toEqual(["authorised", "succeeded", "unconfirmed"]);
  });

  it("VAT NOT included: the amount rules are unverified, so a captured, valid payment is never 'succeeded' on the amount check alone", async () => {
    configure("false");
    ok({ Payment: { ID: 920, ValidPayment: true, Amount: 46.02, CustomerID: 77 } }); // looks like price + 18% VAT - plausible, not proven
    const result = await provider.charge({ ...charge, vatIncluded: false });
    expect(result).toMatchObject({ status: "unconfirmed", mode: "capture", reportedValid: true, unconfirmedReason: "amount-rules-unverified", requiresReconciliation: true, amountAgorot: 4602 });
    // even an amount that equals the price exactly is not proof when VAT is not included
    ok({ Payment: { ID: 921, ValidPayment: true, Amount: 39 } });
    expect(await provider.charge({ ...charge, vatIncluded: false })).toMatchObject({ status: "unconfirmed", unconfirmedReason: "amount-rules-unverified" });
    // an amount BELOW the price is inconsistent whatever the VAT rule: an error, not a result
    ok({ Payment: { ID: 922, ValidPayment: true, Amount: 30 } });
    await expect(provider.charge({ ...charge, vatIncluded: false })).rejects.toMatchObject({ kind: "invalid-response" });
    // VAT included and paid exactly: the amount is proven -> 'succeeded'
    ok({ Payment: { ID: 923, ValidPayment: true, Amount: 39 } });
    expect(await provider.charge({ ...charge, vatIncluded: true })).toMatchObject({ status: "succeeded", unconfirmedReason: null, requiresReconciliation: false });
    // authorise-only is unaffected by the amount rules (it is never revenue)
    delete process.env.SUMIT_DRY_RUN;
    ok({ Payment: { ID: 924, ValidPayment: true, Amount: 46.02 } });
    expect(await provider.charge({ ...charge, vatIncluded: false })).toMatchObject({ status: "authorised", requiresReconciliation: false });
  });

  it("a BusinessError is NOT classified as a certain refusal: it THROWS 'rejected' (SUMIT does not document it as 'nothing was charged') and carries no result", async () => {
    configure("false");
    reply({ Status: 1, UserErrorMessage: "העסקה נדחתה", Data: null });
    await expect(provider.charge(charge)).rejects.toMatchObject({ kind: "rejected", detail: "העסקה נדחתה" });
  });

  it("an unreadable payment (ValidPayment missing / not a boolean) or one that disagrees with the request THROWS - uncertain, no automatic retry", async () => {
    configure("false");
    for (const payment of [{ ID: 900, Amount: 39 }, { ID: 900, Amount: 39, ValidPayment: "true" }, { ID: 900, Amount: 40, ValidPayment: true }, { ID: 900, CustomerID: 78, Amount: 39, ValidPayment: true }]) {
      ok({ Payment: payment });
      await expect(provider.charge(charge), JSON.stringify(payment)).rejects.toMatchObject({ kind: "invalid-response" });
    }
    expect(fetchMock).toHaveBeenCalledTimes(4); // exactly one request per charge: nothing retried
  });

  it("NO trustworthy answer THROWS - the outcome is unknown and must be reconciled, never retried blindly", async () => {
    configure("false");
    fetchMock.mockRejectedValueOnce(new Error("timeout"));
    await expect(provider.charge(charge)).rejects.toMatchObject({ kind: "network" });
    reply({ Status: 2, TechnicalErrorDetails: "boom", Data: null });
    await expect(provider.charge(charge)).rejects.toMatchObject({ kind: "provider-error" });
    fetchMock.mockResolvedValueOnce(new Response("<html>", { status: 500 }));
    await expect(provider.charge(charge)).rejects.toMatchObject({ kind: "invalid-response" });
  });

  it("refuses an out-of-range amount or a missing idempotency key before any request", async () => {
    for (const amountAgorot of [0, -1, 39.5, MAX_CHARGE_AGOROT + 1]) {
      await expect(provider.charge({ ...charge, amountAgorot })).rejects.toBeInstanceOf(PaymentProviderError);
    }
    await expect(provider.charge({ ...charge, uniqueKey: "  " })).rejects.toMatchObject({ kind: "invalid-input" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("the ceiling still allows the highest plan price (490 ILS yearly)", () => {
    expect(MAX_CHARGE_AGOROT).toBeGreaterThanOrEqual(49_000);
  });
});

describe("the document id of a charge (the id is kept, the link is not)", () => {
  it("a captured charge carries the document id the client resolved from Data.DocumentID", async () => {
    configure("false");
    ok({ Payment: { ID: 900, CustomerID: 77, ValidPayment: true, Amount: 39, DocumentID: 0 }, DocumentID: 2503151205 });
    expect(await provider.charge(charge)).toMatchObject({ status: "succeeded", documentId: "2503151205" });
  });

  it("no document is null, never 0", async () => {
    configure("false");
    ok({ Payment: { ID: 901, CustomerID: 77, ValidPayment: true, Amount: 39 } });
    expect((await provider.charge(charge)).documentId).toBeNull();
  });
});

describe("listPayments (read-only, for reconciliation)", () => {
  const row = (id: number, customerId: number | null, amount = 39) => ({ ID: id, CustomerID: customerId, ValidPayment: true, Amount: amount, Date: "2026-11-24T10:31:00Z" });
  const window = { customerId: "77", from: new Date("2026-11-24T09:00:00Z"), to: new Date("2026-11-24T12:00:00Z") };

  it("returns only this customer's payments, as read-backs (never 'succeeded'), and says whether the list is complete", async () => {
    ok({ Payments: [row(1, 77), row(2, 78), row(3, 77, 49)], HasNextPage: false });
    const result = await provider.listPayments(window);
    expect(result.complete).toBe(true);
    expect(result.payments.map((p) => p.paymentId)).toEqual(["1", "3"]);
    for (const payment of result.payments) expect(payment).toMatchObject({ mode: "unknown", status: "unconfirmed", requiresReconciliation: true });
    expect(paths()).toEqual(["/billing/payments/list/"]);
  });

  it("reads further pages, at most five, and a list with more pages than that is INCOMPLETE", async () => {
    for (let page = 0; page < 5; page += 1) ok({ Payments: [row(10 + page, 78)], HasNextPage: true });
    const result = await provider.listPayments(window);
    expect(result.complete).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(bodyOf(1).StartIndex).toBe(1);
  });

  it("a row without a customer, or an empty page that claims a next page, makes it incomplete", async () => {
    ok({ Payments: [row(1, null), row(2, 77)], HasNextPage: false });
    expect((await provider.listPayments(window)).complete).toBe(false);
    ok({ Payments: [], HasNextPage: true });
    expect((await provider.listPayments(window)).complete).toBe(false);
  });

  it("an unreadable list is an error, never an empty list", async () => {
    ok({ Payments: "nope", HasNextPage: false });
    await expect(provider.listPayments(window)).rejects.toMatchObject({ kind: "invalid-response" });
  });
});
