import { isValidBusinessSlug, suggestSlugFromEnglishName } from "@/utils/business-slug";

function randomSuffix(): string {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => "abcdefghijklmnopqrstuvwxyz0123456789"[b % 36]).join("");
}

/**
 * Since the 2026-12-02 business model a Plus / Premium business goes live right at registration (there is
 * no admin step any more that used to set the English URL), so the slug must already be a clean English
 * one: the business name itself when it is English, otherwise "business-xxxxxx". Attempt 0 uses the bare
 * English name; every retry (a slug collision) adds a random suffix. The admin can still change it later
 * (changeBusinessSlugAction).
 */
export function registrationSlug(businessName: string, attempt: number, suffix: () => string = randomSuffix): string {
  const english = suggestSlugFromEnglishName(businessName);
  if (isValidBusinessSlug(english)) return attempt === 0 ? english : `${english}-${suffix()}`;
  return `business-${suffix()}`;
}
