# גיבוי ידני של המסד החי, עם הוכחת שחזור (לפני כל מיגרציה חיה)

תאריך: 2026-11-06. **המסמך לא הופעל.** לא בוצע שום ייצוא, והסקריפטים לא נגעו במסד החי. הארגון בתוכנית **Free** (נבדק מול ה-API של Supabase): אין גיבוי אוטומטי, ולכן הגיבוי הזה הוא ה"גיבוי הזמין" היחיד, ללא שדרוג בתשלום.

## מה הדרך הזו נותנת, ומה לא
- **נותנת:** קובצי SQL (סכמה ונתונים של סכמת `public`) שנוצרו על ידך במחשב שלך, **ו"מניפסט"**: לכל טבלה מספר שורות וגיבוב של התוכן (ללא נתוני שורות). הפקודה `backup:verify` משחזרת את הקבצים למסד זמני מקומי, משווה לכל טבלה, ומדפיסה `RESTORE PROVEN` רק אם כל הטבלאות זהות.
- **לא כוללת:** חשבונות המשתמשים (`auth.users`, סיסמאות, כניסות), קבצים באחסון (Storage), Edge Functions, והגדרות הפרויקט. Supabase מוציאה אותם מכוונה מהייצוא. המיגרציות של החבילה **לא נוגעות** בהם, ולכן גיבוי `public` מכסה את מה שהן משנות. הוא אינו תחליף לגיבוי פרויקט שלם.
- **רגישות:** הקבצים מכילים נתונים אישיים. התיקייה `backups/` ב-`.gitignore`. שמרי אותם מחוץ לריפו (דיסק מוצפן), ולעולם לא בצ'אט.

## הכנה חד-פעמית (במחשב שלך)
1. **Docker Desktop פעיל.** ה-CLI של Supabase מריץ `pg_dump` בתוך קונטיינר, והשחזור המקומי רץ גם הוא בקונטיינר (למחשב הזה אין `pg_dump` או `psql`, והבדיקה בוצעה היום: Docker מותקן אך כבוי).
2. **מסד Postgres זמני מקומי לאימות:**
   ```bash
   docker run --rm -d --name pg-verify -e POSTGRES_PASSWORD=postgres -p 55432:5432 postgres:17
   ```
3. **מחרוזת החיבור, בלי להציג אותה ובלי לשלוח אותה לאף אחד:** ב-Dashboard → **Connect** → העתיקי את ה-**Session pooler** (פורט 5432; לא Transaction pooler 6543). הדביקי אותה בשורת PowerShell שמסתירה את הקלט:
   ```powershell
   $s = Read-Host "Live DB connection string (hidden)" -AsSecureString
   $env:LIVE_DB_URL = [System.Net.NetworkCredential]::new('', $s).Password
   $env:TEST_DATABASE_URL = "postgres://postgres:postgres@127.0.0.1:55432/postgres"
   ```
   המשתנה חי רק בחלון הזה. הכלי קורא אותו מהסביבה בלבד, לא מדפיס ולא כותב אותו לקובץ, ומסרב לכל מארח שאינו של Supabase.

## הייצוא (סמוך למיגרציה, ללא פעילות באתר בין השלבים)
**מיקום הקבצים: `C:\LiveBackups\naveh-shamir\2026-11-06`** (תיקייה חדשה). היא מחוץ ל-Git, מחוץ לתיקיית הפרויקט (D:\סטודיו 2025, שמסונכרנת ל-Drive), מחוץ ל-`C:\Users\HOME\OneDrive` ומחוץ ל-`G:`. אל תשמרי את הקבצים בתיקיית הפרויקט (`backups/` מוחרגת מ-Git אך לא מסנכרון).
```powershell
$bk = "C:\LiveBackups\naveh-shamir\2026-11-06"; New-Item -ItemType Directory -Force $bk | Out-Null
npm run backup:manifest -- --out "$bk\pre.json"
npx supabase db dump --db-url $env:LIVE_DB_URL -f "$bk\schema.sql"
npx supabase db dump --db-url $env:LIVE_DB_URL -f "$bk\data.sql" --data-only
npm run backup:manifest -- --out "$bk\post.json"
npm run backup:compare -- "$bk\pre.json" "$bk\post.json"
```
**אל תוסיפי `--use-copy`:** הכלי טוען רק INSERT, וברירת המחדל של ה-CLI היא INSERT.
**מה כלול:** סכמת `public` בלבד, כל 24 הטבלאות שבה (`admin_audit_log`, `admin_notification_*`, `billing_*`, `business_*`, `community_news`, `contact_messages`, `essential_numbers`, `events`, `hero_gallery_images`, `marketplace_listings`, `neighborhood_whatsapp_groups`, `profiles`, `rate_limit_hits`, `site_content_pages`) עם הפונקציות, הטריגרים, מדיניות RLS וההרשאות שלהן; ב-`data.sql` כל השורות של הטבלאות האלה. **לא כלול:** `auth`, `storage`, סכמות של תוספים, תפקידים מותאמים. **`data.sql` מכיל מידע אישי** (פרטי עסקים ובעלים, הודעות יצירת קשר): לא לפתוח, לא להציג ולא לשתף.
- `pre` ו-`post` נלקחים לפני ואחרי הייצוא. אם הם **זהים**, שום דבר לא נכתב בין לבין, ולכן הנתונים בקבצים שווים למניפסט. אם הם שונים, חוזרים על הכל.
- כל מניפסט נלקח בטרנזקציה אחת **לקריאה בלבד** (`repeatable read`) שמתבטלת בסוף.

## אימות השחזור
```bash
npm run backup:verify -- --schema "C:\LiveBackups\naveh-shamir\2026-11-06\schema.sql" --data "C:\LiveBackups\naveh-shamir\2026-11-06\data.sql" --manifest "C:\LiveBackups\naveh-shamir\2026-11-06\post.json"
docker stop pg-verify
```
תוצאה תקינה: `RESTORE PROVEN: N tables restored ... every row count and content hash equals the manifest`.
כל כשל מודפס עם הסיבה (משפט SQL שנכשל, טבלה חסרה, מספר שורות שונה, תוכן שונה) ויוצא בקוד שגיאה. **אין להחיל מיגרציה בלי `RESTORE PROVEN`.**

## מה נבדק, ומה לא
- נבדק מקומית (`backup-check.dbtest.ts` על Postgres 17 ו-18, ו-`backup-tooling.guard.test.ts`): שחזור נאמן מוכח; שורה שאבדה, ערך ששונה, סכמה שבורה ו-COPY נדחים; המניפסט אינו מכיל נתוני שורות; ה-URL לא מודפס ולא נכתב; מארח שאינו Supabase, או פורט 6543, נדחים.
- **נבדק גם מול `pg_dump` אמיתי (2026-11-06):** על מסד דמה מקומי (Postgres 17.11 בקונטיינר) הופקו `pg_dump --schema-only` ו-`--data-only --inserts` אמיתיים (כולל שורות `\restrict`, `CREATE SCHEMA public`, מערכים, jsonb ועברית), והכלי הדפיס `RESTORE PROVEN`. זו אינה בדיקה מול המסד החי.
- **לא נבדק:** מול קובץ שנוצר בפועל על ידי `supabase db dump` מהמסד החי (ה-CLI עוטף `pg_dump` ומסנן סכמות של Supabase). בבדיקות היחידה רצו גם מול קובץ בצורת dump שנכתב ידנית. אם הדמפ האמיתי כולל משהו שהתחליפים (roles, `auth.uid()`, סכמת `auth` ריקה) אינם מכסים, הכלי ייכשל ויציין את המשפט המדויק, ולא ידווח הצלחה.
- הסכמה נטענת בקפדנות: השגיאה הראשונה עוצרת. הנתונים נטענים כמו בשחזור נתונים בלבד (בלי בדיקת מפתחות זרים), כי `auth.users` אינו בגיבוי.
- חיבור ל-Supabase משתמש ב-SSL בלי אימות שרשרת תעודות (`rejectUnauthorized: false`), כמקובל בחיבורי Node ל-Supabase, ולכן הוא מוגבל לקריאה בלבד ולמארחי Supabase בלבד.
