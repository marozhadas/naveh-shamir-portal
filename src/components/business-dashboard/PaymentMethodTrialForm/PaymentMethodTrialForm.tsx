"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/Button";
import { activateTrialWithPaymentMethodAction, savePaymentMethodForRegistrationAction } from "@/app/business/dashboard/payment-actions";
import { TRIAL_DAYS } from "@/data/subscription-pricing";
import { CardTrustBadges } from "./CardTrustBadges";
import { COMMUNICATION_ERROR_MESSAGE, tokenizeWithPayer, type PayerFieldErrors, type TokenizeResult } from "./tokenize-payer";
import styles from "./PaymentMethodTrialForm.module.css";

/** The slice of PayMe's Hosted Fields (JSAPI) this form uses — https://github.com/PayMeService/payme-jsapi */
type PayMeHostedField = { mount: (selector: string) => Promise<unknown> };
type PayMeInstance = {
  hostedFields: () => { create: (type: string, options?: Record<string, unknown>) => PayMeHostedField };
  tokenize: (saleData: Record<string, unknown>) => Promise<TokenizeResult>;
  teardown?: () => void;
};
type PayMeGlobal = {
  create: (apiKey: string, options: Record<string, unknown>) => Promise<PayMeInstance>;
  fields: { NUMBER: string; EXPIRATION: string; CVC: string };
};
declare global {
  interface Window {
    PayMe?: PayMeGlobal;
  }
}

const PAYER_INPUT_SUFFIX = { firstName: "fn", lastName: "ln", email: "em", phone: "ph" } as const;

const HOSTED_FIELDS_SCRIPT = "https://cdn.payme.io/hf/v1/hostedfields.js";

function loadHostedFieldsScript(): Promise<void> {
  if (window.PayMe) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>(`script[src="${HOSTED_FIELDS_SCRIPT}"]`);
    const script = existing ?? document.createElement("script");
    script.addEventListener("load", () => resolve(), { once: true });
    script.addEventListener("error", () => reject(new Error("script-load-failed")), { once: true });
    if (!existing) {
      script.src = HOSTED_FIELDS_SCRIPT;
      script.async = true;
      document.head.appendChild(script);
    }
  });
}

type PaymentMethodTrialFormProps = {
  /** The key PayMe's Hosted Fields is initialised with — passed by the server only to the signed-in owner of an eligible business. */
  hostedFieldsKey: string;
  testMode: boolean;
  trialDays: number;
  planName: string;
  /** e.g. "49 ₪ לחודש" — display only; the server decides the real price from the stored plan + interval. */
  priceLabel: string;
  amountValue: string;
  /**
   * Set when the form is step 6 of the registration wizard: the pending registration whose card is being saved (the server checks
   * it belongs to the signed-in owner). In that mode nothing is charged or started: the card is only kept until an admin approves
   * the business. Without it the form is the post-approval trial start on /business/trial.
   */
  registrationId?: string;
  /** Called after a successful save instead of the default redirect to the dashboard. */
  onCompleted?: () => void;
};

/**
 * Card entry for starting the trial. Card number, expiry and CVV live inside PayMe's own Hosted Fields iframes:
 * they never touch our page's DOM, our JavaScript or our server. Only PayMe's opaque token (+ the masked card)
 * is sent to our server action, which validates everything again.
 */
export function PaymentMethodTrialForm({ hostedFieldsKey, testMode, trialDays, planName, priceLabel, amountValue, registrationId, onCompleted }: PaymentMethodTrialFormProps) {
  const router = useRouter();
  const uid = useId();
  const instanceRef = useRef<PayMeInstance | null>(null);
  const [sessionKey, setSessionKey] = useState(0);
  const [ready, setReady] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Short, safe diagnostic from a PayMe refusal (error kind / status / field names - never values), shown so it can be quoted to support.
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [consent, setConsent] = useState(false);
  const [payer, setPayer] = useState({ firstName: "", lastName: "", email: "", phone: "" });
  const [fieldErrors, setFieldErrors] = useState<PayerFieldErrors>({});

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        await loadHostedFieldsScript();
        if (cancelled || !window.PayMe) return;
        const instance = await window.PayMe.create(hostedFieldsKey, { testMode, language: "he", tokenIsPermanent: true });
        if (cancelled) return;
        const fields = instance.hostedFields();
        const style = { base: { "font-size": "16px", color: "#1e3857" }, invalid: { color: "#b3261e" } };
        const number = fields.create(window.PayMe.fields.NUMBER, { placeholder: "מספר כרטיס", styles: style });
        const expiration = fields.create(window.PayMe.fields.EXPIRATION, { placeholder: "MM/YY", styles: style });
        const cvc = fields.create(window.PayMe.fields.CVC, { placeholder: "CVV", styles: style });
        await Promise.all([number.mount(`#${CSS.escape(uid)}-number`), expiration.mount(`#${CSS.escape(uid)}-expiry`), cvc.mount(`#${CSS.escape(uid)}-cvc`)]);
        if (cancelled) return;
        instanceRef.current = instance;
        setReady(true);
      } catch {
        if (!cancelled) setLoadError(true);
      }
    })();
    return () => {
      cancelled = true;
      instanceRef.current?.teardown?.();
      instanceRef.current = null;
      // A new PayMe session (after a tokenize attempt) starts not-ready again.
      setReady(false);
    };
  }, [hostedFieldsKey, testMode, uid, sessionKey]);

  const handleSubmit = useCallback(async () => {
    setError(null);
    setErrorCode(null);
    if (!consent) {
      setError("יש לאשר את תנאי השימוש ותנאי תקופת הניסיון כדי להמשיך.");
      return;
    }
    const instance = instanceRef.current;
    if (!instance) return;
    setFieldErrors({});
    setBusy(true);
    try {
      // Validate the payer fields first (PayMe's SDK rejects empty / malformed ones), tokenize with the normalized phone, and
      // turn any refusal into a Hebrew message. Nothing is sent to PayMe when a payer field is invalid, and the card fields stay.
      const tokenized = await tokenizeWithPayer(instance.tokenize, payer, { label: `${planName} — נווה שמיר`, amount: { currency: "ILS", value: amountValue } });
      if (tokenized.status === "invalid") {
        setFieldErrors(tokenized.fieldErrors);
        const first = (["firstName", "lastName", "email", "phone"] as const).find((key) => tokenized.fieldErrors[key]);
        setError(first ? tokenized.fieldErrors[first]! : null);
        if (first) document.getElementById(`${uid}-${PAYER_INPUT_SUFFIX[first]}`)?.focus();
        return;
      }
      if (tokenized.status === "failed") {
        setError(tokenized.message);
        setErrorCode(tokenized.code);
        // A tokenize attempt that PayMe actually processed consumes its session - start a fresh one for the next try.
        if (tokenized.restartSession) setSessionKey((value) => value + 1);
        return;
      }

      const outcome = registrationId
        ? await savePaymentMethodForRegistrationAction({ registrationId, token: tokenized.token, cardMask: tokenized.cardMask, consent })
        : await activateTrialWithPaymentMethodAction({ token: tokenized.token, cardMask: tokenized.cardMask, consent });
      if (outcome.status === "success") {
        if (onCompleted) {
          onCompleted();
          return;
        }
        router.push("/business/dashboard");
        router.refresh();
        return;
      }
      setError(outcome.message ?? "אירעה תקלה. לא בוצע חיוב.");
      setSessionKey((value) => value + 1);
    } catch {
      // Reached only by a real communication / server failure (the server action or the network) - tokenization problems are handled above.
      setError(COMMUNICATION_ERROR_MESSAGE);
      setSessionKey((value) => value + 1);
    } finally {
      setBusy(false);
    }
  }, [amountValue, consent, onCompleted, payer, planName, registrationId, router, uid]);

  if (loadError) {
    return (
      <p className={styles.error} role="alert">
        לא הצלחנו לטעון את טופס התשלום המאובטח. רעננו את העמוד ונסו שוב.
      </p>
    );
  }

  return (
    <div className={styles.form}>
      {registrationId ? (
        <p className={styles.lead}>
          הזינו אמצעי תשלום כדי להשלים את ההרשמה. <strong>לא מתבצע חיוב עכשיו.</strong> לאחר שהצוות יאשר את העסק תתחיל תקופת ניסיון ({TRIAL_DAYS} ימים, או 90 ימים בהטבת פיילוט), ולאחריה יתבצע חיוב לפי המסלול שנבחר ({priceLabel}, מחיר השקה), בהתאם לתנאים.
        </p>
      ) : (
        <p className={styles.lead}>
          כדי להפעיל את {trialDays} ימי הניסיון יש להזין אמצעי תשלום. <strong>לא יבוצע חיוב במהלך תקופת הניסיון</strong> — החיוב הראשון ({priceLabel}, מחיר השקה) יתבצע רק בסיומה, אלא אם תבטלו קודם.
        </p>
      )}

      <div className={styles.grid}>
        <div className={styles.field}>
          <label htmlFor={`${uid}-fn`}>שם פרטי *</label>
          <input
            id={`${uid}-fn`}
            autoComplete="given-name"
            required
            aria-required="true"
            aria-invalid={Boolean(fieldErrors.firstName)}
            aria-describedby={fieldErrors.firstName ? `${uid}-fn-error` : undefined}
            value={payer.firstName}
            onChange={(e) => setPayer((p) => ({ ...p, firstName: e.target.value }))}
          />
          {fieldErrors.firstName && (
            <p id={`${uid}-fn-error`} className={styles.fieldError}>
              {fieldErrors.firstName}
            </p>
          )}
        </div>
        <div className={styles.field}>
          <label htmlFor={`${uid}-ln`}>שם משפחה *</label>
          <input
            id={`${uid}-ln`}
            autoComplete="family-name"
            required
            aria-required="true"
            aria-invalid={Boolean(fieldErrors.lastName)}
            aria-describedby={fieldErrors.lastName ? `${uid}-ln-error` : undefined}
            value={payer.lastName}
            onChange={(e) => setPayer((p) => ({ ...p, lastName: e.target.value }))}
          />
          {fieldErrors.lastName && (
            <p id={`${uid}-ln-error`} className={styles.fieldError}>
              {fieldErrors.lastName}
            </p>
          )}
        </div>
        <div className={styles.field}>
          <label htmlFor={`${uid}-em`}>אימייל *</label>
          <input
            id={`${uid}-em`}
            type="email"
            dir="ltr"
            autoComplete="email"
            required
            aria-required="true"
            aria-invalid={Boolean(fieldErrors.email)}
            aria-describedby={fieldErrors.email ? `${uid}-em-error` : undefined}
            value={payer.email}
            onChange={(e) => setPayer((p) => ({ ...p, email: e.target.value }))}
          />
          {fieldErrors.email && (
            <p id={`${uid}-em-error`} className={styles.fieldError}>
              {fieldErrors.email}
            </p>
          )}
        </div>
        <div className={styles.field}>
          <label htmlFor={`${uid}-ph`}>טלפון *</label>
          <input
            id={`${uid}-ph`}
            type="tel"
            dir="ltr"
            autoComplete="tel"
            inputMode="tel"
            required
            aria-required="true"
            aria-invalid={Boolean(fieldErrors.phone)}
            aria-describedby={fieldErrors.phone ? `${uid}-ph-error` : undefined}
            value={payer.phone}
            onChange={(e) => setPayer((p) => ({ ...p, phone: e.target.value }))}
          />
          {fieldErrors.phone && (
            <p id={`${uid}-ph-error`} className={styles.fieldError}>
              {fieldErrors.phone}
            </p>
          )}
        </div>
      </div>

      <div className={styles.cardBox} aria-busy={!ready}>
        <div className={styles.field}>
          <span className={styles.fieldLabel}>מספר כרטיס</span>
          <div id={`${uid}-number`} className={styles.hosted} />
        </div>
        <div className={styles.cardRow}>
          <div className={styles.field}>
            <span className={styles.fieldLabel}>תוקף</span>
            <div id={`${uid}-expiry`} className={styles.hosted} />
          </div>
          <div className={styles.field}>
            <span className={styles.fieldLabel}>CVV</span>
            <div id={`${uid}-cvc`} className={styles.hosted} />
          </div>
        </div>
        <p className={styles.secure}>פרטי הכרטיס מוזנים ישירות בטופס המאובטח של PayMe ואינם נשמרים או עוברים בשרתי הפורטל.</p>
        <CardTrustBadges />
      </div>

      <label className={styles.consent}>
        <input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} />
        <span>
          {registrationId
            ? `אני מאשר/ת: לא מתבצע חיוב עכשיו; לאחר אישור העסק תתחיל תקופת ניסיון (${TRIAL_DAYS} ימים, או 90 ימים בהטבת פיילוט); ולאחר תקופת הניסיון יתבצע חיוב לפי המסלול שנבחר, בהתאם לתנאי השימוש.`
            : "קראתי ואני מאשר/ת את תנאי השימוש ואת תנאי תקופת הניסיון והחיוב שלאחריה."}
        </span>
      </label>

      {error && (
        <p className={styles.error} role="alert">
          {error}
          {errorCode && (
            <>
              {" "}
              <span dir="ltr">(קוד: {errorCode})</span>
            </>
          )}
        </p>
      )}

      <Button type="button" variant="accent" fullWidth disabled={!ready || busy} onClick={handleSubmit}>
        {busy ? "מפעילים…" : registrationId ? "שמירת אמצעי התשלום והשלמת ההרשמה" : `הפעלת ${trialDays} ימי ניסיון`}
      </Button>
    </div>
  );
}
