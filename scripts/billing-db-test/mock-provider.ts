import { PaymentProviderError, type ChargeInput, type ListPaymentsInput, type ListedPayments, type PaymentProvider, type PaymentResult } from "@/domain/payments/payment-provider";

/** A mock of SUMIT: programmable answers, and a record of every call. It never touches the network. */
export function paymentResult(overrides: Partial<PaymentResult> = {}): PaymentResult {
  return {
    paymentId: "PAY-1",
    customerId: "2503329106",
    status: "succeeded",
    mode: "capture",
    reportedValid: true,
    unconfirmedReason: null,
    requiresReconciliation: false,
    amountAgorot: 3900,
    occurredAt: new Date().toISOString(),
    providerStatusText: "000",
    documentUrl: "https://example.invalid/never-stored",
    documentId: "DOC-1",
    cardMask: null,
    ...overrides,
  };
}

export type ChargeScript = (input: ChargeInput, callNumber: number) => PaymentResult | Promise<PaymentResult>;

export function mockProvider(options: { dryRun?: boolean; charge?: ChargeScript; getPayment?: (id: string) => PaymentResult | Promise<PaymentResult>; savePaymentMethod?: (input: unknown) => { customerId: string; paymentMethodId: string | null; cardMask: string | null } | Promise<{ customerId: string; paymentMethodId: string | null; cardMask: string | null }>; listPayments?: (input: ListPaymentsInput) => ListedPayments | Promise<ListedPayments> } = {}) {
  const calls = { save: [] as unknown[], charge: [] as ChargeInput[], getPayment: [] as string[], listPayments: [] as ListPaymentsInput[], other: 0 };
  let counter = 0;
  const provider: PaymentProvider = {
    id: "sumit",
    dryRun: options.dryRun ?? false,
    async savePaymentMethod(input) {
      // Only a customer's card replacement may save a card: the runner and the reconciliation must never, so an unscripted call is counted and refused.
      if (!options.savePaymentMethod) {
        calls.other += 1;
        throw new Error("the runner must never save a payment method");
      }
      calls.save.push(input);
      return options.savePaymentMethod(input);
    },
    async getPaymentMethod() {
      calls.other += 1;
      throw new Error("the runner must never read a payment method");
    },
    async removePaymentMethod() {
      calls.other += 1;
      throw new Error("the runner must never remove a payment method");
    },
    async charge(input) {
      calls.charge.push(input);
      counter += 1;
      const script = options.charge ?? ((_input, n) => paymentResult({ paymentId: `PAY-${n}`, documentId: `DOC-${n}`, amountAgorot: input.amountAgorot, mode: options.dryRun ? "authorise-only" : "capture", status: options.dryRun ? "authorised" : "succeeded" }));
      return script(input, counter);
    },
    async getPayment(id) {
      calls.getPayment.push(id);
      if (!options.getPayment) throw new PaymentProviderError("provider-error", "getPayment is not scripted");
      return options.getPayment(id);
    },
    async listPayments(input) {
      calls.listPayments.push(input);
      if (!options.listPayments) throw new PaymentProviderError("provider-error", "listPayments is not scripted");
      return options.listPayments(input);
    },
  };
  return { provider, calls };
}
