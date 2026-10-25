import { NextResponse } from "next/server";
import { handleBillingRun } from "@/lib/billing/billing-endpoint";
import { productionEndpointDeps } from "@/lib/billing/production-deps";

export const dynamic = "force-dynamic";

/**
 * The billing scheduler endpoint - DISABLED by default and connected to NO schedule (there is no cron entry for it anywhere).
 * Everything - the two switches, the bearer secret, the 404 for anything unauthorised - is in lib/billing/billing-endpoint.ts.
 */
export async function POST(request: Request): Promise<Response> {
  return handleBillingRun(request, productionEndpointDeps());
}

// Only POST exists: a GET (what a cron service sends by default) must look like a missing route.
export function GET(): Response {
  return new NextResponse(null, { status: 404 });
}
