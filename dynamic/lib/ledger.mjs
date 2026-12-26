/**
 * What the paid runs against a host have moved so far, kept next to the results
 * (docs/dynamic/results/<host>-spend.json) so that every run together stays within 1 USDC.
 * movedAtomic is the test wallet's USDC before minus after the run; when the balance could not be read,
 * the run's planned maximum counts instead.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const ledgerFile = (dir, host) => join(dir, `${host}-spend.json`);

export function readLedger(file) {
  if (!existsSync(file)) return { runs: [] };
  const j = JSON.parse(readFileSync(file, "utf8"));
  return { runs: Array.isArray(j.runs) ? j.runs : [] };
}

export function spentAtomic(ledger) {
  return ledger.runs.reduce((s, r) => s + BigInt(r.movedAtomic ?? r.plannedAtomic ?? 0), 0n);
}

export function appendRun(file, run) {
  const l = readLedger(file);
  l.runs.push(run);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(l, null, 2) + "\n");
  return l;
}
