/** "39 ₪" / "39.50 ₪": a final, VAT-included amount in agorot for a customer-facing message. Pure. */
export function formatAgorotLabel(agorot: number): string {
  return `${(agorot / 100).toLocaleString("he-IL", { minimumFractionDigits: agorot % 100 === 0 ? 0 : 2, maximumFractionDigits: 2 })} ₪`;
}
