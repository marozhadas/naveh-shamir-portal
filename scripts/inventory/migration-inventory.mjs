import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The exact list of what the three pending migrations create or change, READ FROM THE SQL FILES (not typed by hand), so the activation
 * package cannot drift from them. `npm run inventory` prints it as JSON; a unit test compares it with docs/sumit-stage-2c-db-inventory.json.
 * Pure reading: it connects to nothing.
 */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const MIGRATIONS = [
  "supabase/pending-migrations/20261026000000_billing_automation_foundation.sql",
  "supabase/pending-migrations/20261027000000_billing_runner_foundation.sql",
  "supabase/pending-migrations/20261028000000_billing_customer_flows.sql",
];
export const BASELINE = "scripts/billing-db-test/baseline.sql";

const code = (file) => readFileSync(path.join(ROOT, file), "utf8").split("\n").filter((line) => !line.trim().startsWith("--")).join("\n");

export function buildInventory() {
  const baseline = code(BASELINE);
  const liveFunctions = new Set([...baseline.matchAll(/create (?:or replace )?function public\.(\w+)\(/g)].map((m) => m[1]));
  const liveTables = new Set([...baseline.matchAll(/create table public\.(\w+)/g)].map((m) => m[1]));

  const inventory = { files: MIGRATIONS.map((f) => path.basename(f)), newTables: [], addedColumns: [], functions: [], triggers: [], indexes: [], liveObjectsTouched: [] };
  const seenFunctions = new Map();

  for (const file of MIGRATIONS) {
    const sql = code(file);
    const name = path.basename(file);
    for (const m of sql.matchAll(/create table public\.(\w+)/g)) inventory.newTables.push({ table: m[1], file: name });
    for (const m of sql.matchAll(/alter table public\.(\w+)\s+([^;]*);/g)) {
      for (const c of m[2].matchAll(/add column (\w+)/g)) inventory.addedColumns.push({ table: m[1], column: c[1], file: name, liveTable: liveTables.has(m[1]) });
    }
    for (const m of sql.matchAll(/create (or replace )?function public\.(\w+)\(/g)) {
      const fn = m[2];
      const replaced = Boolean(m[1]);
      const previous = seenFunctions.get(fn);
      const kind = liveFunctions.has(fn) ? "REPLACES A LIVE FUNCTION" : previous ? "replaces the version of an earlier migration of this package" : "new";
      if (previous) previous.replacedIn = name;
      const entry = { name: fn, file: name, kind, orReplace: replaced };
      seenFunctions.set(fn, entry);
      inventory.functions.push(entry);
    }
    for (const m of sql.matchAll(/create trigger (\w+)\s+(before|after)\s+([a-z ]+?)\s+on public\.(\w+)/g)) inventory.triggers.push({ trigger: m[1], timing: `${m[2]} ${m[3].trim()}`, table: m[4], file: name, liveTable: liveTables.has(m[4]) });
    for (const m of sql.matchAll(/create (unique )?index (\w+) on public\.(\w+)/g)) inventory.indexes.push({ index: m[2], unique: Boolean(m[1]), table: m[3], file: name });
  }

  const live = new Set();
  for (const c of inventory.addedColumns) if (c.liveTable) live.add(`column ${c.table}.${c.column}`);
  for (const t of inventory.triggers) if (t.liveTable) live.add(`trigger ${t.trigger} on ${t.table} (${t.timing})`);
  for (const f of inventory.functions) if (f.kind === "REPLACES A LIVE FUNCTION") live.add(`function ${f.name}() replaced`);
  inventory.liveObjectsTouched = [...live].sort();
  // a function that a later migration replaces is reported once, as the final version
  inventory.functions.sort((a, b) => a.name.localeCompare(b.name) || a.file.localeCompare(b.file));
  return inventory;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) console.log(JSON.stringify(buildInventory(), null, 2));
