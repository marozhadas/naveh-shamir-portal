/**
 * The isolated billing database tests may only ever talk to a Postgres on THIS machine. Anything else - above all a Supabase host (the
 * live project's database is shared with the live site) - is refused before a connection is opened.
 */
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

export function assertLocalTestDatabase(rawUrl: string | undefined): URL {
  if (!rawUrl) throw new Error("TEST_DATABASE_URL is not set");
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error("TEST_DATABASE_URL is not a valid URL");
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") throw new Error("TEST_DATABASE_URL must be a postgres:// URL");
  if (!LOCAL_HOSTS.has(url.hostname.toLowerCase())) throw new Error(`refusing to run: the host "${url.hostname}" is not local (only localhost / 127.0.0.1 / ::1 are allowed)`);
  if (/supabase|pooler|amazonaws|neon\.tech|vercel/i.test(rawUrl)) throw new Error("refusing to run: the URL looks like a hosted database");
  return url;
}

/** The same URL pointing at another database name on the same local server. */
export function withDatabaseName(url: URL, name: string): string {
  if (!/^[a-z0-9_]{1,60}$/.test(name)) throw new Error("invalid database name");
  const copy = new URL(url.toString());
  copy.pathname = `/${name}`;
  return copy.toString();
}
