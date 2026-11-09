# גיבוי ידני של המסד החי, עם הוכחת שחזור (לפני כל מיגרציה חיה)

הארגון בתוכנית **Free** (אין גיבוי אוטומטי), ולכן זה ה"גיבוי הזמין" היחיד, ללא שדרוג בתשלום.
**בוצע ב-2026-11-09 (ראי "תוצאת הריצה" בסוף).** הנוהל כאן הוא מה שהורץ בפועל.

## מה הדרך הזו נותנת, ומה לא
- **נותנת:** קובצי SQL של סכמת `public` (24 טבלאות, פונקציות, טריגרים, מדיניות RLS והרשאות) ונתוניה, **ומניפסט**: לכל טבלה מספר שורות וגיבוב תוכן (ללא נתוני שורות). `backup:verify` משחזר את הקבצים למסד Postgres זמני מקומי, משווה כל טבלה, ומדפיס `RESTORE PROVEN` רק אם הכל זהה.
- **לא כוללת:** `auth` (חשבונות), `storage` (קבצים ומטא-דאטה), Edge Functions, הגדרות הפרויקט, ו**הגדרות pg_cron** (הג'וב `trial-lifecycle-maintenance-hourly`, `0 * * * *`, `select public.run_trial_lifecycle_maintenance();`, רשום ב-`docs/sumit-stage-2c-activation-package.md`).
- **שים לב (CLI 3.0.0):** `supabase db dump --data-only` כותב גם שורות של `auth` ו-`storage` (חשבונות, סשנים, טוקנים). לכן `data.sql` **רגיש במיוחד**. הצעד `backup:public-only` מפיק ממנו `data.public.sql` שמכיל רק `public`. את `data.sql` המלא יש למחוק מיד אחרי הסינון (בריצה של 2026-11-09 הוא נמחק); הקובץ השמור הוא `data.public.sql` בלבד.
- **רגישות:** הקבצים מכילים נתונים אישיים. לא לפתוח, לא להציג ולא לשתף.

## מיקום
`C:\LiveBackups\naveh-shamir\2026-11-06`: מחוץ ל-Git, מחוץ לתיקיית הפרויקט (D:\ שמסונכרנת ל-Drive), מחוץ ל-OneDrive ול-`G:`.

## הנוהל (PowerShell: להשתמש ב-`npx.cmd` וב-`npm.cmd`, כי `npx.ps1` חסום במחשב)
1. **Docker Desktop פעיל** (ה-CLI מריץ `pg_dump` בקונטיינר, והאימות רץ בקונטיינר Postgres 17).
2. **התחברות חד-פעמית של ה-CLI** (דורשת דפדפן ואישור): `npx.cmd supabase login`, ואז בתיקיית עבודה מחוץ לפרויקט (`C:\LiveBackups\naveh-shamir\cli-work`): `npx.cmd supabase link --project-ref nzhbwbbxnrcaiubgpjlc`. אין צורך בסיסמת מסד: ה-CLI יוצר תפקיד התחברות זמני `cli_login_postgres` (תוקף שעה).
3. **מסד האימות המקומי:** `docker run --rm -d --name pg-verify -e POSTGRES_PASSWORD=postgres -p 127.0.0.1:55432:5432 postgres:17`
4. **מניפסט לפני** (קריאה בלבד): `LIVE_DB_URL` דורש סיסמה, ולכן בהרצה הזו הוא הופק בשאילתת SELECT אחת דרך חיבור הקריאה-בלבד של ה-MCP (אותה נוסחת גיבוב כמו `buildManifest`: ספירה ו-`md5` מצטבר של `md5(שורה::text)` ב-`TimeZone=UTC`).
5. **הייצוא** (מתיקיית העבודה, ללא סיסמה): `npx.cmd supabase db dump --linked -f <תיקייה>\schema.sql` ו-`npx.cmd supabase db dump --linked --data-only -f <תיקייה>\data.sql`. אל תוסיפי `--use-copy`.
6. **מניפסט אחרי** ו-`npm.cmd run backup:compare -- pre.json post.json`: זהים = לא נכתב דבר בין לבין.
7. **סינון ל-public:** `npm.cmd run backup:public-only -- --data <תיקייה>\data.sql --out <תיקייה>\data.public.sql`
8. **אימות שחזור:** `$env:TEST_DATABASE_URL = "postgres://postgres:postgres@127.0.0.1:55432/postgres"` ואז `npm.cmd run backup:verify -- --schema <תיקייה>\schema.sql --data <תיקייה>\data.public.sql --manifest <תיקייה>\post.json`
9. `docker stop pg-verify`.

## מה הכלי עושה בשחזור
משחזר למסד זמני מקומי עם תחליפים לסכמת `auth` (טבלה ריקה, `auth.uid()`), לתפקידי Supabase, ולסכמת `extensions`. דילוג מפורש (ומדווח, לא שקט) על משפטים שקיימים רק בפלטפורמה: `pg_cron`, `supabase_vault`, פרסום `supabase_realtime`. הסכמה נטענת בקפדנות (השגיאה הראשונה עוצרת). הנתונים נטענים בלי בדיקת מפתחות זרים (`auth.users` אינו בגיבוי). הקבצים נקראים ללא שינוי של ערכי טקסט (ירידות שורה `\r\n`, גרשיים, שורות שמתחילות ב-`\`).

## תוצאת הריצה (2026-11-09)
- **פלט האימות:** `RESTORE PROVEN: 24 tables restored ... every row count and content hash equals the manifest.` שלושה משפטים של הפלטפורמה דולגו (`pg_cron`, `supabase_vault`, `ALTER PUBLICATION supabase_realtime`).
- **מניפסטים לפני ואחרי:** זהים.
- **קבצים (בתיקייה):** `schema.sql` (79,084 בתים), `data.public.sql` (160,070; public בלבד), `pre.json`, `post.json`. `data.sql` המלא (206,629 בתים; כלל 7 הוספות auth ו-2 הוספות storage) **נמחק ב-2026-11-09 באישור מפורש**, לאחר אימות גודל וגיבוב; `data.public.sql` מכיל 0 שורות auth/storage ו-20 הוספות public.
- **הבדל שנמצא ותוקן בכלי תוך כדי:** הניקוי הראשון של הכלי החליף `\r\n` ל-`\n` בתוך ערכי טקסט, וחמש טבלאות נכשלו באימות ("same row count but the content differs"). התיקון מוגן בבדיקה (`backup-tooling.guard.test.ts`).
- **תפקיד זמני במסד החי:** `cli_login_postgres` נוצר על ידי ה-CLI, `rolcanlogin=true`, `rolvaliduntil` שעה אחרי היצירה (כבר פג). נבדק ב-2026-11-09: לא סופר-יוזר, ללא CREATEROLE/CREATEDB/BYPASSRLS, 0 חיבורים פעילים, חבר רק ב-`postgres` (הוענק על ידי `supabase_admin`), אין לו חברים, אין בעלות על אובייקטים ואין הרשאות תלויות. ניסיון `drop role` דרך חיבור ה-MCP נדחה (`42501`: נדרשים CREATEROLE ואופציית ADMIN על התפקיד), ולכן **התפקיד עדיין קיים**; לא הורחבה הרשאה. הוא אינו פעיל, וה-CLI משתמש מחדש באותו שם בהתחברות הבאה.

## מגבלות
- נבדק מקומית (Postgres 17 ו-18): שחזור נאמן מוכח; שורה שאבדה, ערך ששונה, סכמה שבורה ו-COPY נדחים; ערכי טקסט עם `\r\n` נשמרים; המניפסט אינו מכיל נתוני שורות.
- חיבור ישיר בסיסמה (`LIVE_DB_URL`) משתמש ב-SSL בלי אימות שרשרת תעודות (`rejectUnauthorized: false`), מוגבל למארחי Supabase ולקריאה בלבד. בהרצה הזו לא נעשה בו שימוש.
- ספירת הגיבוב אינה מוכיחה כל סוג נתון (למשל עמודות שמופיעות אחרת במסד אחר); היא הוכחה לטבלאות של הפרויקט הזה בלבד.
