"use client";

import { useState } from "react";
import { Button } from "@/components/ui/Button";
import { SumitCardForm } from "@/components/business-dashboard/SumitCardForm/SumitCardForm";
import { continueSubscriptionAction } from "@/app/business/dashboard/continue-subscription-actions";

type ContinueSubscriptionCardProps = {
  companyId: number;
  apiPublicKey: string;
  registrationId: string;
  copy: { lead: string; consent: string; submit: string };
  /** What the owner reads once the card is saved (it depends on the state: charge at the end of the trial, or soon). */
  doneMessage: string;
};

/** The card form of the "continue the subscription" page, and the message once it is saved. Which business is continued is decided on the server. */
export function ContinueSubscriptionCard({ companyId, apiPublicKey, registrationId, copy, doneMessage }: ContinueSubscriptionCardProps) {
  const [done, setDone] = useState(false);
  if (done) {
    return (
      <div role="status">
        <p>{doneMessage}</p>
        <Button href="/business/dashboard/subscription" variant="accent">
          לדף המנוי
        </Button>
      </div>
    );
  }
  return <SumitCardForm companyId={companyId} apiPublicKey={apiPublicKey} registrationId={registrationId} onCompleted={() => setDone(true)} saveAction={continueSubscriptionAction} copy={copy} />;
}
