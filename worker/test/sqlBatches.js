// Each input is already a complete statement. Never split inside a trigger
// or a quoted value. D1 exec treats a newline as a statement boundary.
export function sqlBatches(statements) {
  const batches = [];
  let batch = "";
  for (const sql of statements) {
    const statement = sql.trim().replace(/;$/, "").replace(/\n/g, " ") + ";";
    if (batch && batch.length + 1 + statement.length > 48_000) {
      batches.push(batch);
      batch = "";
    }
    batch += (batch ? " " : "") + statement;
  }
  if (batch) batches.push(batch);
  return batches;
}
