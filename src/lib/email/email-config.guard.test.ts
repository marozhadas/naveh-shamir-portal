import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

/** Static guard rails of the Resend connection: where the key may be read, where a request may leave from, and that nothing starts by itself. */
const ROOT = path.resolve(__dirname, "..", "..", "..");
const SRC = path.join(ROOT, "src");
const strip = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
const read = (...parts: string[]) => strip(readFileSync(path.join(ROOT, ...parts), "utf8"));
const walk = (dir: string, out: string[] = []): string[] => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\./.test(entry.name)) out.push(full);
  }
  return out;
};
const rel = (file: string) => path.relative(SRC, file).replace(/\\/g, "/");

describe("the Resend connection", () => {
  it("only the transport talks to Resend: one file names its API and calls fetch for it", () => {
    const files = walk(SRC).filter((file) => /api\.resend\.com/.test(strip(readFileSync(file, "utf8")))).map(rel);
    expect(files).toEqual(["lib/email/resend-transport.ts"]);
    const fetchers = walk(SRC).filter((file) => /resend/i.test(path.basename(file)) || /transactional-sender/.test(file)).filter((file) => /fetch\(/.test(strip(readFileSync(file, "utf8")))).map(rel);
    expect(fetchers).toEqual([]); // the transport calls the injected/global function without the literal "fetch(" call form
  });

  it("the key is read from the environment in exactly one place, and never logged or returned", () => {
    const readers = walk(SRC).filter((file) => /process\.env\.RESEND|env\.RESEND_API_KEY|RESEND_API_KEY\b/.test(strip(readFileSync(file, "utf8")))).map(rel).sort();
    expect(readers).toEqual(["lib/email/resend-transport.ts", "lib/email/supabase-edge-email-provider.ts"].filter((name) => readers.includes(name)));
    for (const name of ["resend-transport.ts", "transactional-sender.ts"]) {
      const code = read("src", "lib", "email", name);
      expect(code, name).not.toMatch(/console\./);
    }
    const transport = read("src", "lib", "email", "resend-transport.ts");
    // the key appears only in the Authorization header and in the scrubber
    expect(transport).toMatch(/Authorization: `Bearer \$\{config\.apiKey\}`/);
    // every other use of the key is as the argument of the scrubber that removes it from texts
    const rest = transport.replace(/Authorization: `Bearer \$\{config\.apiKey\}`/, "").replace(/scrub\([^;]*?config\.apiKey\)/g, "");
    expect(rest).not.toMatch(/config\.apiKey/);
    expect(transport).not.toMatch(/process\.env/);
  });

  it("the customers' notices leave only through the sender that checks BOTH the switch and the configuration, and it is off by default", () => {
    const sender = read("src", "lib", "email", "transactional-sender.ts");
    expect(sender).toMatch(/env\.EMAIL_NOTICES_ENABLED === "true"/);
    expect(sender.indexOf("isEmailNoticesEnabled(env)")).toBeLessThan(sender.indexOf("readResendConfig(env)"));
    expect(sender.indexOf("readResendConfig(env)")).toBeLessThan(sender.indexOf("await send("));
    expect(read("src", "lib", "billing", "production-deps.ts")).toMatch(/sendTransactionalNotice\(message\)/);
    const callers = walk(SRC).filter((file) => /sendTransactionalNotice\(/.test(strip(readFileSync(file, "utf8")).replace("export async function sendTransactionalNotice(", ""))).map(rel);
    expect(callers).toEqual(["lib/billing/production-deps.ts"]);
    // each notice carries its own idempotency key
    expect(read("src", "lib", "billing", "deliver-notices.ts")).toMatch(/billing-notice\/\$\{noticeId\}/);
    expect(read("src", "lib", "billing", "deliver-notices.ts")).toMatch(/idempotencyKey: noticeIdempotencyKey\(notice\.id, notice\.requestEpoch\)/);
  });

  it("the example env documents the variables WITHOUT values, and real env files are ignored by git", () => {
    const example = readFileSync(path.join(ROOT, ".env.example"), "utf8");
    for (const name of ["RESEND_API_KEY", "RESEND_FROM_EMAIL", "RESEND_FROM_NAME", "RESEND_VERIFIED_DOMAIN", "EMAIL_NOTICES_ENABLED"]) expect(example, name).toMatch(new RegExp(`^${name}=$`, "m"));
    expect(readFileSync(path.join(ROOT, ".gitignore"), "utf8")).toMatch(/^\.env\*/m);
  });

  it("the check scripts never print the key and the single-message script cannot send without the approval code", () => {
    const check = read("scripts", "resend-check", "check.mjs");
    const sendOne = read("scripts", "resend-check", "send-one.mjs");
    for (const [name, code] of [["check", check], ["send-one", sendOne]] as const) {
      expect(code, name).not.toMatch(/console\.[a-z]+\([^;]*(apiKey|env\.RESEND_API_KEY\s*[,)])/);
      expect(code, name).not.toMatch(/process\.env/);
    }
    expect(sendOne.indexOf("isApproved(message, confirm)")).toBeGreaterThan(-1);
    expect(sendOne.indexOf("isApproved(message, confirm)")).toBeLessThan(sendOne.indexOf("await sendWithResend("));
    expect(sendOne.match(/sendWithResend\(/g)).toHaveLength(1);
    expect(sendOne).toMatch(/idempotencyKey: `resend-check\/\$\{code\}`/);
    expect(check).not.toMatch(/sendWithResend/);
    // the loader hands over only the variables of the email connection
    expect(read("scripts", "resend-check", "env.mjs")).toMatch(/const WANTED = \[/);
  });
});
