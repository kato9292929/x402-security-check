/** Spending limits for paid cases. Amounts are USDC atomic units (6 decimals). */
export const MAX_TOTAL_ATOMIC = 1_000_000n; // 1 USDC
export const MAX_RATE_LIMIT_COUNT = 60;

export class LimitExceeded extends Error {
  constructor(message) {
    super(message);
    this.name = "LimitExceeded";
  }
}

export const usdc = (atomic) => {
  const a = BigInt(atomic);
  return `${a / 1_000_000n}.${(a % 1_000_000n).toString().padStart(6, "0")}`.replace(/0+$/, "").replace(/\.$/, ".0");
};

/**
 * Sum of the most each paid case could move (if every defense failed). Throws above 1 USDC.
 * extraAtomic: what the target's own routes add (7-2 accountRoutes). spentAtomic: what earlier runs
 * already moved (lib/ledger.mjs), so that the runs together stay within 1 USDC.
 */
export function planBudget(cases, { extraAtomic = 0n, spentAtomic = 0n } = {}) {
  const lines = cases.filter((c) => c.paid).map((c) => ({ id: c.id, atomic: BigInt(c.maxSpendAtomic ?? 0) }));
  if (BigInt(extraAtomic) > 0n) lines.push({ id: "7-2", atomic: BigInt(extraAtomic) });
  const total = lines.reduce((s, l) => s + l.atomic, 0n);
  if (total > MAX_TOTAL_ATOMIC) throw new LimitExceeded(`paid cases could move ${usdc(total)} USDC, above the 1 USDC limit; nothing was sent`);
  const spent = BigInt(spentAtomic);
  if (total > 0n && spent + total > MAX_TOTAL_ATOMIC) {
    throw new LimitExceeded(`earlier runs already moved ${usdc(spent)} USDC; with this run's ${usdc(total)} USDC the total would be above the 1 USDC limit; nothing was sent`);
  }
  return { lines, total, spent };
}

/** 6-3 runs only with an explicit count (1..60) and interval. */
export function rateLimitPlan(count, intervalMs) {
  if (count === undefined && intervalMs === undefined) return null;
  const n = Number(count);
  const ms = Number(intervalMs);
  if (!Number.isInteger(n) || n < 1) throw new LimitExceeded("--rate-limit-count must be an integer from 1 to 60");
  if (n > MAX_RATE_LIMIT_COUNT) throw new LimitExceeded(`--rate-limit-count ${n} is above the limit of ${MAX_RATE_LIMIT_COUNT}`);
  if (!Number.isFinite(ms) || ms < 0) throw new LimitExceeded("--rate-limit-interval-ms is required with --rate-limit-count");
  return { count: n, intervalMs: ms };
}
