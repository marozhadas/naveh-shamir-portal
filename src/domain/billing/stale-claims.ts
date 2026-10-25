/**
 * Attempts that were CLAIMED but never finished. Pure.
 *
 * A claimed attempt means a request to the provider may have been sent. If the run that claimed it died, the attempt is NEVER freed
 * and NEVER re-run: it becomes `uncertain`, which blocks the subscription until a person has looked at SUMIT and resolved it
 * (reconciliation). There is no automatic retry, so there is no path from "stale claim" back to "free to charge".
 */

export type OpenAttempt = { id: string; status: "claimed" | "uncertain" | "succeeded" | "failed" | "abandoned"; claimedAt: Date };

export function findStaleClaims(attempts: OpenAttempt[], now: Date, leaseMs: number): string[] {
  if (!Number.isFinite(leaseMs) || leaseMs <= 0) throw new RangeError("leaseMs must be a positive number");
  return attempts.filter((attempt) => attempt.status === "claimed" && now.getTime() - attempt.claimedAt.getTime() >= leaseMs).map((attempt) => attempt.id);
}
