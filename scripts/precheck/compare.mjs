/**
 * Reconciles a snapshot of the LIVE database (scripts/precheck/live-schema-snapshot.sql) with what the migrations were written and tested
 * against (scripts/precheck/expected-live-schema.json, produced from the baseline of the isolated suite). Pure: two JSON documents in, a
 * verdict out; it connects to nothing.
 *
 * The migrations may be applied only when `ok` is true:
 *  - every expected table / column (same type, same nullability) / constraint / index / trigger / row-level-security setting is in the live database
 *    (extra things in the live database are fine: they are reported as notes, not as problems);
 *  - the function the package REPLACES (expire_due_trials) has exactly the body the rollback restores - if someone edited it, the rollback would be wrong;
 *  - NOTHING of the package exists yet (no new table, no new function, none of the new columns): otherwise it is already applied, or half applied.
 */


export function compareSnapshots(expected, actual, newObjects) {
  const problems = [];
  const notes = [];
  const problem = (text) => problems.push(text);

  for (const [table, expectedColumns] of Object.entries(expected.tables ?? {})) {
    const liveColumns = actual.tables?.[table];
    if (!liveColumns) {
      problem(`table ${table} is missing in the live database`);
      continue;
    }
    for (const column of expectedColumns) {
      const live = liveColumns.find((candidate) => candidate.column === column.column);
      if (!live) problem(`column ${table}.${column.column} is missing in the live database`);
      else if (live.type !== column.type || live.nullable !== column.nullable) problem(`column ${table}.${column.column} differs: expected ${column.type}/${column.nullable}, live ${live.type}/${live.nullable}`);
    }
    for (const live of liveColumns) if (!expectedColumns.some((column) => column.column === live.column)) notes.push(`live column ${table}.${live.column} is not in the baseline (fine)`);
  }

  for (const [group, label] of [["constraints", "constraint"], ["indexes", "index"]]) {
    for (const [table, expectedItems] of Object.entries(expected[group] ?? {})) {
      for (const item of expectedItems) {
        const live = (actual[group]?.[table] ?? []).find((candidate) => candidate.name === item.name);
        if (!live) problem(`${label} ${item.name} on ${table} is missing in the live database`);
        else if (live.def !== item.def) problem(`${label} ${item.name} on ${table} differs from what the migrations were tested against`);
      }
    }
  }

  for (const [table, expectedTriggers] of Object.entries(expected.triggers ?? {})) {
    for (const trigger of expectedTriggers) if (!(actual.triggers?.[table] ?? []).includes(trigger)) problem(`trigger ${trigger} on ${table} is missing in the live database`);
  }
  for (const [table, enabled] of Object.entries(expected.rowLevelSecurity ?? {})) {
    if (actual.rowLevelSecurity?.[table] !== enabled) problem(`row level security of ${table} is ${actual.rowLevelSecurity?.[table]} in the live database, expected ${enabled}`);
  }

  for (const [name, expectedFunction] of Object.entries(expected.functions ?? {})) {
    const live = actual.functions?.[name];
    if (!live) problem(`function ${name}() is missing in the live database`);
    else if (live.bodyMd5 !== expectedFunction.bodyMd5 || live.securityDefiner !== expectedFunction.securityDefiner || live.config !== expectedFunction.config) {
      problem(`function ${name}() is NOT the version the package replaces and its rollback restores (body, security or settings differ): stop and compare it by hand`);
    }
  }

  // functions the package only USES (the updated-at trigger function): they must exist, whatever their body
  for (const fn of expected.requiredFunctions ?? []) if (!(actual.allPublicFunctions ?? []).includes(fn)) problem(`function ${fn}() is missing in the live database`);

  // a clean slate: nothing of the package exists yet
  for (const table of newObjects?.tables ?? []) if ((actual.allPublicTables ?? []).includes(table)) problem(`table ${table} already exists: the package looks already (or half) applied`);
  for (const fn of newObjects?.functions ?? []) if ((actual.allPublicFunctions ?? []).includes(fn)) problem(`function ${fn}() already exists: the package looks already (or half) applied`);
  for (const { table, column } of newObjects?.columns ?? []) {
    if ((actual.tables?.[table] ?? []).some((candidate) => candidate.column === column)) problem(`column ${table}.${column} already exists: the package looks already (or half) applied`);
  }

  return { ok: problems.length === 0, problems, notes, subscriptionCounts: actual.subscriptionCounts ?? [], launchRowsWithStart: actual.launchRowsWithStart ?? null };
}

/** The names of what the package creates, from the migration inventory (never typed by hand). */
export function newObjectsFromInventory(inventory) {
  const replaced = new Set(inventory.functions.filter((entry) => entry.kind === "REPLACES A LIVE FUNCTION").map((entry) => entry.name));
  return {
    tables: inventory.newTables.map((entry) => entry.table),
    functions: [...new Set(inventory.functions.map((entry) => entry.name).filter((name) => !replaced.has(name)))],
    columns: inventory.addedColumns.filter((entry) => entry.liveTable).map((entry) => ({ table: entry.table, column: entry.column })),
  };
}

