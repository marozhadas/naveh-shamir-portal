/** How long a registration is shown as "new" in the admin area. */
export const NEW_BUSINESS_DAYS = 14;

export function isNewBusiness(createdAt: string, now: Date): boolean {
  return now.getTime() - new Date(createdAt).getTime() < NEW_BUSINESS_DAYS * 24 * 60 * 60 * 1000;
}
