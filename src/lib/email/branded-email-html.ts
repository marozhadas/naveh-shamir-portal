/**
 * The branded HTML wrapper of the portal's emails. Pure: the plain text of a notice + the site origin in, a complete HTML document out.
 * The plain text stays the single source of the wording (and is still sent as the text alternative); this only dresses it in the site's
 * look: the logo on top, the navy/yellow/lime brand colours (src/styles/tokens.css), RTL Hebrew, a button for every link that stands alone
 * on its line, and a short footer. Email clients ignore most CSS, so the layout is tables with inline styles and system fonts.
 */

const NAVY = "#1e3857";
const INK = "#0b1a30";
const YELLOW = "#efc40f";
const LIME = "#c4ef3a";
const SLATE = "#5a6b7d";
const PAGE_BG = "#f8fafc";
const FONT = "Heebo, Assistant, Arial, 'Segoe UI', sans-serif";

const escapeHtml = (value: string): string =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const URL_ONLY = /^https?:\/\/\S+$/;
const URL_IN_TEXT = /(https?:\/\/[^\s<]+)/g;

/** "לניהול העסק: https://..." -> a label and a link; a bare link -> a button with the fallback label. */
function renderLine(line: string): string {
  const trimmed = line.trim();
  if (URL_ONLY.test(trimmed)) {
    const href = escapeHtml(trimmed);
    return `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:8px 0 16px 0"><tr><td style="background:${YELLOW};border-radius:999px"><a href="${href}" style="display:inline-block;padding:12px 28px;font-family:${FONT};font-size:16px;font-weight:700;color:${INK};text-decoration:none">להמשך בקישור</a></td></tr></table>`;
  }
  const withLinks = escapeHtml(trimmed).replace(URL_IN_TEXT, (url) => `<a href="${url}" style="color:${NAVY};font-weight:700;text-decoration:underline">${url}</a>`);
  return `<p style="margin:0 0 14px 0;font-family:${FONT};font-size:16px;line-height:1.7;color:${INK}">${withLinks}</p>`;
}

export function renderBrandedEmailHtml(input: { subject: string; text: string; siteOrigin: string }): string {
  const origin = input.siteOrigin.replace(/\/+$/, "");
  const body = input.text
    .split("\n")
    .map((line) => (line.trim() === "" ? "" : renderLine(line)))
    .join("\n");

  return `<!DOCTYPE html>
<html lang="he" dir="rtl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(input.subject)}</title>
</head>
<body style="margin:0;padding:0;background:${PAGE_BG}">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${PAGE_BG};padding:24px 12px">
<tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#ffffff;border-radius:16px;overflow:hidden;border:1px solid #e2e8f0">
<tr><td align="center" style="background:${NAVY};padding:22px 24px;border-bottom:4px solid ${LIME}"><a href="${escapeHtml(origin)}" style="text-decoration:none"><img src="${escapeHtml(origin)}/images/logo-white.png" alt="נווה שמיר" width="150" style="display:block;border:0;height:auto;max-width:150px"></a></td></tr>
<tr><td dir="rtl" align="right" style="padding:28px 28px 8px 28px;text-align:right">
${body}
</td></tr>
<tr><td dir="rtl" align="center" style="padding:16px 28px 28px 28px;text-align:center;font-family:${FONT};font-size:13px;line-height:1.6;color:${SLATE};border-top:1px solid #e2e8f0">
פורטל נווה שמיר · <a href="${escapeHtml(origin)}" style="color:${SLATE}">${escapeHtml(origin.replace(/^https?:\/\//, ""))}</a>
</td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;
}
