/**
 * x402 dynamic check. Sends requests (and, with --paid, payments) only to a host listed in targets.json.
 *
 *   node dynamic/run.mjs --host jin.x402jp.com                    # unpaid cases
 *   node dynamic/run.mjs --host jin.x402jp.com --paid             # + paid cases (X402_DYNAMIC_SOLANA_SECRET_KEY)
 *   node dynamic/run.mjs --host jin.x402jp.com --rate-limit-count 30 --rate-limit-interval-ms 200   # + 6-3
 *   options: --only 5-1,5-2   --out <dir>   --plan (print the plan and the paid total, send nothing)
 *            --expire-wait-s 90 (2-2)
 */
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { LimitExceeded, planBudget, rateLimitPlan, usdc } from "./lib/budget.mjs";
import { send as httpSend } from "./lib/http.mjs";
import { usdcBalance } from "./lib/balance.mjs";
import { appendRun, ledgerFile, readLedger, spentAtomic } from "./lib/ledger.mjs";
import { jstDate, row, writeResults } from "./lib/record.mjs";
import { resolveTarget, rpcFor, TargetNotAllowed } from "./lib/targets.mjs";
import { secretForms, WALLET_ENV } from "./lib/wallet.mjs";

const ROOT = resolve(fileURLToPath(import.meta.url), "..", "..");

export function parseArgs(argv) {
  const a = { only: undefined, paid: false, plan: false };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const v = () => argv[++i];
    if (k === "--host") a.host = v();
    else if (k === "--paid") a.paid = true;
    else if (k === "--plan") a.plan = true;
    else if (k === "--only") a.only = v().split(",").map((s) => s.trim());
    else if (k === "--out") a.out = v();
    else if (k === "--rate-limit-count") a.rateLimitCount = v();
    else if (k === "--rate-limit-interval-ms") a.rateLimitIntervalMs = v();
    else if (k === "--expire-wait-s") a.expireWaitS = Number(v());
    else throw new Error(`unknown option ${k}`);
  }
  return a;
}

async function loadCases(target) {
  const mod = await import(`./cases/${target.cases}.mjs`);
  return mod;
}

/** Runs the selected cases. Every request goes through `send`, which only reaches the target host. */
export async function runCheck(args, deps = {}) {
  const env = deps.env ?? process.env;
  const log = deps.log ?? ((s) => process.stderr.write(s + "\n"));
  const target = resolveTarget(args.host, deps.targets); // throws before anything is sent
  const { unpaidCases, paidCases, rateLimitCase } = deps.cases ?? (await loadCases(target));
  const pick = (c) => !args.only || args.only.includes(c.id);
  const rl = rateLimitPlan(args.rateLimitCount, args.rateLimitIntervalMs); // throws above 60
  const paid = args.paid ? paidCases.filter(pick) : [];
  const out = args.out ?? join(ROOT, "docs", "dynamic", "results");
  const ledgerPath = ledgerFile(out, target.host);
  const extraAtomic = paid.some((c) => c.id === "7-2") ? (target.accountRoutes ?? []).reduce((s, r) => s + BigInt(r.maxAtomic ?? 0), 0n) : 0n;
  const budget = planBudget(paid, { extraAtomic, spentAtomic: paid.length ? spentAtomic(readLedger(ledgerPath)) : 0n }); // throws above 1 USDC, this run or all runs
  const plan = {
    target: target.host,
    unpaid: unpaidCases.filter(pick).map((c) => c.id),
    paid: paid.map((c) => c.id),
    rateLimit: rl ? `${rl.count} 回・間隔 ${rl.intervalMs}ms` : "実行しない（--rate-limit-count と --rate-limit-interval-ms を付けたときだけ）",
    paidTotalUsdc: usdc(budget.total),
    spentBeforeUsdc: usdc(budget.spent ?? 0n),
  };
  log(`対象: ${plan.target}`);
  log(`決済なし: ${plan.unpaid.join(" ") || "なし"}`);
  log(`決済あり: ${plan.paid.join(" ") || "なし"}（動きうる合計 ${plan.paidTotalUsdc} USDC、これまでの使用 ${plan.spentBeforeUsdc} USDC、累計の上限 1 USDC）`);
  log(`6-3: ${plan.rateLimit}`);
  if (args.plan) return { plan, rows: [] };

  const send = deps.send ?? httpSend;
  const sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const ctx = { target, send, sleep, state: {}, expireWaitMs: (args.expireWaitS ?? 90) * 1000 };
  const secrets = secretForms(env);
  const startedAt = new Date();
  const rows = [];
  const add = (c, results) => {
    for (const r of results) rows.push(row({ id: c.id, title: c.title, code: c.code, ...r }));
  };
  const runOne = async (c, ...extra) => {
    log(`- ${c.id} ${c.title}`);
    try {
      add(c, await c.run(ctx, ...extra));
    } catch (e) {
      add(c, [{ verdict: "na", note: `実行できなかった：${String(e?.message ?? e).slice(0, 200)}` }]);
    }
  };

  // Unpaid cases. 5-2 runs before 5-3 so the dates it returns can be used.
  for (const c of unpaidCases.filter(pick)) await runOne(c);
  if (rl && (!args.only || args.only.includes("6-3"))) await runOne(rateLimitCase, rl);

  // Paid cases.
  const notes = [];
  if (paid.length) {
    let wallet;
    try {
      const { loadWallet } = await import("./lib/wallet.mjs");
      wallet = await (deps.loadWallet ?? loadWallet)(env);
    } catch (e) {
      notes.push(`決済ありのケースは実行していない：${String(e.message).replace(/[A-HJ-NP-Za-km-z1-9]{40,}/g, "[redacted]")}`);
    }
    if (wallet) {
      const payTos = new Set();
      try {
        const res = await send(target, { method: "GET", path: "/api/jin/series" });
        for (const a of res.paymentRequired?.accepts ?? []) payTos.add(a.payTo);
      } catch {
        /* checked below */
      }
      if (payTos.has(wallet.address)) {
        notes.push("検証用ウォレットが payTo と同じアドレスなので、決済ありのケースは実行していない");
      } else {
        const payments = deps.payments ?? { ...(await import("./lib/payments.mjs")), base58: (await import("./lib/wallet.mjs")).base58Encode };
        ctx.wallet = wallet;
        ctx.payments = payments;
        ctx.rpcUrl = (network) => rpcFor(target, network);
        ctx.rpc = deps.rpc ?? (async (network, method, params) => {
          const r = await fetch(rpcFor(target, network), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
          const j = await r.json();
          if (j.error) throw new Error(`${method}: ${j.error.message}`);
          return j.result;
        });
        notes.push(`検証用ウォレット：${wallet.address}`);
        const balance = async () => {
          try {
            return await usdcBalance(ctx.rpc, payments.SOLANA_MAINNET, wallet.address, payments.USDC_MAINNET);
          } catch {
            return null;
          }
        };
        const before = await balance();
        for (const c of paid) await runOne(c);
        const after = await balance();
        const moved = before !== null && after !== null ? before - after : null;
        notes.push(`使った金額：${moved === null ? `残高を読めなかった（上限の ${plan.paidTotalUsdc} USDC を使ったものとして記録）` : `${usdc(moved)} USDC（残高 ${usdc(before)} → ${usdc(after)}）`}`);
        (deps.appendRun ?? appendRun)(ledgerPath, { startedAt: startedAt.toISOString(), plannedAtomic: String(budget.total), movedAtomic: moved === null ? null : String(moved), cases: plan.paid });
      }
    }
  }

  // A second run on the same day gets -2, -3, ... so an earlier result is never overwritten.
  const stem = join(out, `${target.host}-${jstDate(startedAt)}`);
  let file = `${stem}.md`;
  for (let n = 2; existsSync(file); n++) file = `${stem}-${n}.md`;
  const md = (deps.writeResults ?? writeResults)(file, { target, startedAt, rows, notes, summary: `決済ありの合計の上限：${plan.paidTotalUsdc} USDC` }, secrets);
  log(`結果: ${file}`);
  return { plan, rows, file, md };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runCheck(parseArgs(process.argv.slice(2))).catch((e) => {
    if (e instanceof TargetNotAllowed || e instanceof LimitExceeded) {
      process.stderr.write(`止めました：${e.message}\n`);
      process.exit(2);
    }
    process.stderr.write(`${e?.message ?? e}\n`);
    process.exit(1);
  });
}
