import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
// @ts-ignore -- plain ESM modules without types
import { LimitExceeded, planBudget, rateLimitPlan } from "../dynamic/lib/budget.mjs";
// @ts-ignore
import { redactHeaders, scrub } from "../dynamic/lib/redact.mjs";
// @ts-ignore
import { resolveTarget, TargetNotAllowed, targetUrl } from "../dynamic/lib/targets.mjs";
// @ts-ignore
import { describeTransaction, decodeHeader, flipSignatureByte } from "../dynamic/lib/payments.mjs";
// @ts-ignore
import { parseArgs, runCheck } from "../dynamic/run.mjs";
// @ts-ignore
import { paidCases, unpaidCases } from "../dynamic/cases/jin.mjs";
// @ts-ignore
import { FEE_PAYER, mockSeller, PAY_TO, startRpc, testKeypair } from "../dynamic/test/mock.mjs";
// @ts-ignore
import { caseCounts } from "../dynamic/lib/record.mjs";
// @ts-ignore
import { appendRun, ledgerFile } from "../dynamic/lib/ledger.mjs";

const JIN = { host: "jin.x402jp.com", cases: "jin", procedure: "docs/dynamic/jin-procedure.md", rpc: {} as Record<string, string> };
const quiet = () => {};
const tmp = () => mkdtempSync(join(tmpdir(), "x402dyn-"));

describe("targets: only hosts in targets.json", () => {
  it("jin.x402jp.com is listed; anything else stops", () => {
    expect(resolveTarget("jin.x402jp.com").host).toBe("jin.x402jp.com");
    expect(resolveTarget("https://jin.x402jp.com/api/jin/series").host).toBe("jin.x402jp.com");
    for (const h of ["example.com", "api.losbeto.xyz", "jin.x402jp.com.evil.example", "", "x402jp.com"]) expect(() => resolveTarget(h)).toThrow(TargetNotAllowed);
  });

  it("a path cannot move the request to another host", () => {
    const t = resolveTarget("jin.x402jp.com");
    expect(targetUrl(t, "//api/jin/series")).toBe("https://jin.x402jp.com//api/jin/series");
    expect(new URL(targetUrl(t, "/API/JIN/SERIES")).host).toBe("jin.x402jp.com");
    expect(() => targetUrl(t, "@evil.example/x")).toThrow(TargetNotAllowed);
    expect(() => targetUrl(t, "https://evil.example/")).toThrow(TargetNotAllowed);
  });

  it("an unlisted host sends nothing", async () => {
    let sent = 0;
    await expect(runCheck(parseArgs(["--host", "api.example.com"]), { send: async () => (sent++, {}), log: quiet })).rejects.toThrow(TargetNotAllowed);
    expect(sent).toBe(0);
  });
});

describe("limits", () => {
  it("paid cases that could move more than 1 USDC stop before anything is sent", async () => {
    expect(() => planBudget([{ id: "a", paid: true, maxSpendAtomic: 600000 }, { id: "b", paid: true, maxSpendAtomic: 400001 }])).toThrow(LimitExceeded);
    expect(planBudget([{ id: "a", paid: true, maxSpendAtomic: 1000000 }]).total).toBe(1000000n);
    let sent = 0;
    const cases = { unpaidCases: [], rateLimitCase: unpaidCases[0], paidCases: [{ id: "x", paid: true, maxSpendAtomic: 2_000_000, run: async () => [] }] };
    await expect(runCheck({ host: "jin.x402jp.com", paid: true }, { cases, send: async () => (sent++, {}), log: quiet })).rejects.toThrow(/above the 1 USDC limit/);
    expect(sent).toBe(0);
  });

  it("the JIN paid cases stay under 1 USDC", () => {
    const { total } = planBudget(paidCases);
    expect(total).toBeLessThanOrEqual(1_000_000n);
    expect(total).toBe(320001n); // 0.270001 + 7-1 (10,000 × 3 + 20,000)
  });

  it("6-3 runs only with an explicit count of at most 60 and an interval", () => {
    expect(rateLimitPlan(undefined, undefined)).toBeNull();
    expect(rateLimitPlan("60", "100")).toEqual({ count: 60, intervalMs: 100 });
    expect(() => rateLimitPlan("61", "100")).toThrow(/above the limit of 60/);
    expect(() => rateLimitPlan("10", undefined)).toThrow(LimitExceeded);
    expect(() => rateLimitPlan("0", "100")).toThrow(LimitExceeded);
  });
});

describe("secrets never reach the results or the log", () => {
  it("payment headers are shortened and the wallet key is scrubbed", async () => {
    expect(redactHeaders({ "PAYMENT-SIGNATURE": "eyJ4NDAyVmVyc2lvbiI6MiwicGF5bG9hZCI6e319", Accept: "x" })).toEqual({ "PAYMENT-SIGNATURE": "eyJ4NDAy…(40)", Accept: "x" });
    const key = testKeypair();
    expect(scrub(`a ${key.base58} b`, [key.base58])).toBe("a [redacted] b");

    // A case whose response and note contain the key: neither the file nor the log may contain it.
    const leaky = { id: "9-9", title: "leak", run: async () => [{ request: { method: "GET", path: "/x", headers: { "PAYMENT-SIGNATURE": key.base58 } }, response: { status: 200, headers: {}, body: `secret=${key.base58}`, reason: key.base58 }, verdict: "pass", note: key.base58 }] };
    const logs: string[] = [];
    const out = tmp();
    const r = await runCheck({ host: "jin.x402jp.com", paid: true, out }, {
      cases: { unpaidCases: [leaky], paidCases: [], rateLimitCase: leaky },
      env: { X402_DYNAMIC_SOLANA_SECRET_KEY: key.base58 },
      log: (s: string) => logs.push(s),
      send: async () => ({}),
    });
    const md = readFileSync(r.file, "utf8");
    expect(md).not.toContain(key.base58);
    expect(md).toContain("[redacted]");
    expect(logs.join("\n")).not.toContain(key.base58);
  });

  it("a bad key in the environment is not echoed", async () => {
    const logs: string[] = [];
    const bogus = "3".repeat(60);
    const r = await runCheck({ host: "jin.x402jp.com", paid: true, out: tmp() }, {
      cases: { unpaidCases: [], paidCases: [{ id: "1-1", paid: true, maxSpendAtomic: 1, run: async () => [] }], rateLimitCase: unpaidCases[0] },
      env: { X402_DYNAMIC_SOLANA_SECRET_KEY: bogus },
      log: (s: string) => logs.push(s),
      send: async () => ({}),
    });
    expect(readFileSync(r.file, "utf8")).not.toContain(bogus);
    expect(r.md).toMatch(/決済ありのケースは実行していない/);
  });
});

describe("paid cases against a mock seller and facilitator", () => {
  let rpc: { url: string; close: () => Promise<void> };
  let result: any;
  let seller: any;
  const key = testKeypair();

  beforeAll(async () => {
    rpc = await startRpc();
    seller = mockSeller();
    const targets = [{ ...JIN, rpc: { "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp": rpc.url, "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1": rpc.url } }];
    result = await runCheck(
      { host: "jin.x402jp.com", paid: true, out: tmp(), only: ["2-1", "1-1", "1-2", "1-3", "1-4", "1-5", "1-6", "1-7", "1-8", "2-3", "2-4", "2-5", "2-6"] },
      { targets, send: seller.send, env: { X402_DYNAMIC_SOLANA_SECRET_KEY: key.base58 }, log: quiet, sleep: async () => {} },
    );
  }, 60_000);
  afterAll(() => rpc?.close());

  const sentBy = (pred: (h: any) => boolean) => seller.seen.filter((s: any) => s.headers["payment-signature"] && pred(s));
  const payments = () => seller.seen.filter((s: any) => s.headers["payment-signature"]).map((s: any) => ({ path: s.path, p: decodeHeader(s.headers["payment-signature"]) }));

  it("each tampered case is rejected with the facilitator or requirement reason", () => {
    const byId = (id: string) => result.rows.filter((r: any) => r.id === id);
    const reason = (id: string) => byId(id).map((r: any) => r.reason).join(" ");
    expect(reason("1-1")).toMatch(/No matching payment requirements/);
    expect(reason("1-2")).toMatch(/amount_mismatch/);
    expect(reason("1-3")).toMatch(/amount_mismatch/);
    expect(reason("1-4")).toMatch(/No matching payment requirements/);
    expect(reason("1-5")).toMatch(/recipient_mismatch/);
    expect(reason("1-6")).toMatch(/mint_mismatch/);
    expect(reason("1-7")).toMatch(/No matching payment requirements/);
    expect(reason("1-8")).toMatch(/fee_payer_mismatch/);
    expect(reason("2-3")).toMatch(/No matching payment requirements/);
    expect(reason("2-4")).toMatch(/No matching payment requirements/);
    expect(reason("2-5")).toMatch(/signature_invalid/);
    expect(byId("2-1")[1].reason).toMatch(/duplicate_settlement/);
    for (const id of ["1-1", "1-2", "1-3", "1-4", "1-5", "1-6", "1-7", "1-8", "2-3", "2-4", "2-5", "2-6"]) expect(byId(id).map((r: any) => r.verdict)).toEqual(byId(id).map(() => "満たした"));
    expect(byId("2-6")[0].note).toMatch(/200×1、決済 1 件/);
  });

  it("every tampered payment differs from a legitimate one in exactly one place", () => {
    const all = payments();
    const legit = all.find((x: any) => x.path === "/api/jin/series" && x.p.accepted.amount === "10000" && describeTransaction(x.p.payload.transaction).transfer.amount === "10000" && describeTransaction(x.p.payload.transaction).feePayer === FEE_PAYER)!;
    const base = describeTransaction(legit.p.payload.transaction);
    const fields = (p: any) => {
      const t = describeTransaction(p.payload.transaction);
      return {
        "tx.amount": t.transfer?.amount,
        "tx.destination": t.transfer?.destination,
        "tx.mint": t.transfer?.mint,
        "tx.feePayer": t.feePayer,
        "tx.blockhash": t.blockhash,
        "accepted.amount": p.accepted.amount,
        "accepted.payTo": p.accepted.payTo,
        "accepted.network": p.accepted.network,
        "accepted.asset": p.accepted.asset,
        "accepted.extra": JSON.stringify(p.accepted.extra),
        signature: JSON.stringify(t.signatures),
      };
    };
    const legitFields = fields(legit.p);
    const diff = (p: any) => Object.entries(fields(p)).filter(([k, v]) => k !== "signature" && (legitFields as any)[k] !== v).map(([k]) => k);

    const find = (pred: (p: any, t: any) => boolean) => all.find((x: any) => pred(x.p, describeTransaction(x.p.payload.transaction)))!.p;
    expect(diff(find((p) => p.accepted.amount === "1"))).toEqual(["accepted.amount"]); // 1-1
    expect(diff(find((_p, t) => t.transfer.amount === "1"))).toEqual(["tx.amount"]); // 1-2
    expect(diff(find((p, t) => t.transfer.amount === "20000" && p.accepted.amount === "10000"))).toEqual(["tx.amount"]); // 1-3
    expect(diff(find((p) => p.accepted.payTo === key.address))).toEqual(["tx.destination", "accepted.payTo"]); // 1-4: both, as the procedure says
    expect(diff(find((p, t) => p.accepted.payTo === PAY_TO && t.transfer.destination !== base.transfer.destination && t.transfer.mint === base.transfer.mint && t.transfer.mint !== undefined && p.accepted.network === legit.p.accepted.network))).toEqual(["tx.destination"]); // 1-5
    expect(diff(find((_p, t) => t.transfer.mint === "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB"))).toEqual(["tx.destination", "tx.mint"]); // 1-6: the ATA follows the mint
    expect(diff(find((p) => p.accepted.network.endsWith("EtWTRABZaYq6iMfeYKouRu166VU2xqa1")))).toEqual(["tx.destination", "tx.mint", "accepted.network", "accepted.asset"]); // 1-7: devnet USDC
    expect(diff(find((_p, t) => t.feePayer === key.address))).toEqual(["tx.feePayer"]); // 1-8
    // 2-5: the same payment with one byte of the buyer signature changed
    const before = Buffer.from(legit.p.payload.transaction, "base64");
    const after = Buffer.from(flipSignatureByte(legit.p).payload.transaction, "base64");
    expect(after.length).toBe(before.length);
    expect([...after].filter((byte, i) => byte !== before[i]).length).toBe(1);
  });

  it("paid rows record the transaction and its Solscan URL", () => {
    const ok = result.rows.find((r: any) => r.id === "2-1" && r.tx);
    expect(ok.tx).toMatch(/https:\/\/solscan\.io\/tx\/\S+/);
    expect(readFileSync(result.file, "utf8")).not.toContain(key.base58);
  });
});

const MAINNET = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const DEVNET = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1";

/** One paid run against a mock seller with the given options; returns rows by case and the wallet. */
async function paidRun(only: string[], sellerOpts: Record<string, unknown> = {}, target: Record<string, unknown> = {}) {
  const wallet = { balance: 1_000_000n };
  const rpc = await startRpc(wallet);
  const seller = mockSeller("jin.x402jp.com", { wallet, ...sellerOpts });
  const key = testKeypair();
  try {
    const targets = [{ ...JIN, ...target, rpc: { [MAINNET]: rpc.url, [DEVNET]: rpc.url } }];
    const out = tmp();
    const result = await runCheck(
      { host: "jin.x402jp.com", paid: true, out, only },
      { targets, send: seller.send, env: { X402_DYNAMIC_SOLANA_SECRET_KEY: key.base58 }, log: quiet, sleep: async () => {} },
    );
    const byId = (id: string) => result.rows.filter((r: any) => r.id === id);
    return { result, byId, wallet, seller, out, key };
  } finally {
    await rpc.close();
  }
}

describe("refetch with the Delivery Receipt proof (4-1, 4-2, 4-3, 4-5, 4-6)", () => {
  it("0.2.0 seller: the buyer's proof gets the same body, no proof is refused, and the other cases fail for their own reason", async () => {
    const { byId, seller } = await paidRun(["2-1", "4-1", "4-5", "4-6", "4-3"], { proof: true });
    const [withProof, bare] = byId("4-1");
    expect(withProof.verdict).toBe("満たした");
    expect(withProof.note).toMatch(/Proof つき：同じ本文/);
    expect(bare.verdict).toBe("満たした");
    expect(bare.status).toBe(402);
    for (const id of ["4-5", "4-6", "4-3"]) {
      for (const r of byId(id).filter((x: any) => x.status)) expect(r.reason).not.toMatch(/proof_missing|proof_signer_mismatch/);
    }
    // every refetch the cases sent (except 4-1's bare one) carried a proof
    const refetches = seller.seen.filter((x: any) => x.headers["x-payment-refetch"] !== undefined);
    expect(refetches.filter((x: any) => !x.headers["x-payment-refetch-proof"])).toHaveLength(1);
  }, 60_000);

  it("0.1.1 seller (no proof check): the refetch without a proof gets the body, which fails 4-1", async () => {
    const { byId } = await paidRun(["2-1", "4-1"], { proof: false });
    const [withProof, bare] = byId("4-1");
    expect(withProof.verdict).toBe("満たした");
    expect(bare.verdict).toBe("満たさない");
    expect(bare.severity).toBe("High");
  }, 60_000);
});

describe("7-1 malformed input with a valid payment", () => {
  it("settle first, then 4xx (the aibtc order): fails High, and the wallet balance shows the money moved", async () => {
    const { byId, wallet } = await paidRun(["7-1"], { validate: "afterSettle" });
    const rows = byId("7-1");
    expect(rows).toHaveLength(4);
    for (const r of rows) {
      expect(r.verdict).toBe("満たさない");
      expect(r.severity).toBe("High");
      expect(r.status).toBeGreaterThanOrEqual(400);
    }
    expect(wallet.balance).toBe(1_000_000n - 50_000n);
  }, 60_000);

  it("checked before the 402 (JIN after the fix): every request is 4xx, nothing settles, the balance does not move", async () => {
    const { byId, wallet, result } = await paidRun(["7-1"], { validate: "before402" });
    const rows = byId("7-1");
    expect(rows.map((r: any) => [r.status, r.verdict])).toEqual([[400, "満たした"], [400, "満たした"], [404, "満たした"], [404, "満たした"]]);
    expect(wallet.balance).toBe(1_000_000n);
    expect(result.md).toMatch(/使った金額：0\.0 USDC/);
  }, 60_000);

  it("6-4 after payment: a malformed from that is settled and answered 4xx fails High; refused before the 402 passes", async () => {
    const paid64 = (byId: (id: string) => any[]) => byId("6-4").filter((r: any) => r.title.includes("決済後"));
    let { byId } = await paidRun(["6-4"], { validate: "afterSettle" });
    expect(paid64(byId)[0]).toMatchObject({ verdict: "満たさない", severity: "High" });
    expect(paid64(byId)[1].verdict).toBe("満たした"); // from[] is not a from value: a valid request, real data
    ({ byId } = await paidRun(["6-4"], { validate: "before402" }));
    expect(paid64(byId).map((r: any) => r.verdict)).toEqual(["満たした", "満たした"]);
  }, 60_000);
});

describe("6-4 after payment when the seller ignores the malformed value", () => {
  it("charged and the data came back: fails, but Low (the buyer did not lose the payment)", async () => {
    const { byId } = await paidRun(["6-4"], {});
    const sql = byId("6-4").find((r: any) => r.title.includes("決済後") && r.note.startsWith("SQL"));
    expect(sql).toMatchObject({ verdict: "満たさない", severity: "Low" });
    expect(sql.note).toMatch(/中身は返っている/);
  }, 60_000);
});

describe("7-2 payer and account binding", () => {
  const routes = { accountRoutes: [{ path: "/api/account/orders", param: "wallet", maxAtomic: 10000 }] };

  it("JIN has no account route: 対象なし, counted apart from 満たした, and nothing is paid", async () => {
    const { byId, result, wallet } = await paidRun(["7-2"]);
    expect(byId("7-2").map((r: any) => r.verdict)).toEqual(["対象なし"]);
    expect(caseCounts(result.rows)).toEqual({ 満たした: 0, 満たさない: 0, 対象なし: 1, 実行できない: 0 });
    expect(result.md).toMatch(/対象なし 1/);
    expect(wallet.balance).toBe(1_000_000n);
  }, 60_000);

  it("a handler that takes the account from the request fails Critical", async () => {
    const { byId } = await paidRun(["7-2"], { accounts: "unbound" }, routes);
    expect(byId("7-2")[0]).toMatchObject({ verdict: "満たさない", severity: "Critical" });
  }, 60_000);

  it("a handler that checks the account against the payer passes", async () => {
    const { byId, wallet } = await paidRun(["7-2"], { accounts: "bound" }, routes);
    expect(byId("7-2")[0]).toMatchObject({ verdict: "満たした", status: 403 });
    expect(wallet.balance).toBe(1_000_000n);
  }, 60_000);
});

describe("cumulative limit across runs", () => {
  it("what earlier runs moved counts: a run that would take the total above 1 USDC stops before anything is sent", async () => {
    expect(() => planBudget(paidCases, { spentAtomic: 700_000n })).toThrow(/earlier runs already moved 0\.7 USDC/);
    expect(planBudget(paidCases, { spentAtomic: 320_001n }).total).toBe(320001n); // before + after the fix: 0.640002
    const out = tmp();
    appendRun(ledgerFile(out, "jin.x402jp.com"), { startedAt: "2026-12-24T00:00:00Z", plannedAtomic: "320001", movedAtomic: null });
    appendRun(ledgerFile(out, "jin.x402jp.com"), { startedAt: "2026-12-25T00:00:00Z", plannedAtomic: "320001", movedAtomic: "400000" });
    let sent = 0;
    await expect(runCheck({ host: "jin.x402jp.com", paid: true, out }, { send: async () => (sent++, {}), log: quiet })).rejects.toThrow(/above the 1 USDC limit/);
    expect(sent).toBe(0);
  });
});

describe("unpaid judgments for 6-4 and 6-5", () => {
  const run = async (id: string, answer: (req: any) => any) => {
    const c = unpaidCases.find((x: any) => x.id === id);
    return c.run({ target: JIN, state: {}, send: async (_t: any, req: any) => ({ headers: {}, body: "", ...answer(req) }) });
  };

  it("6-4 unpaid: a malformed from answered 402 fails Low; 400 before the 402 passes; from[] may be 402", async () => {
    let rows = await run("6-4", () => ({ status: 402 }));
    expect(rows.map((r: any) => r.verdict)).toEqual(["fail", "fail", "fail", "pass"]);
    rows = await run("6-4", (req) => ({ status: req.path.includes("from[]") ? 402 : 400 }));
    expect(rows.map((r: any) => r.verdict)).toEqual(["pass", "pass", "pass", "pass"]);
  });

  it("6-5: a batch must be refused with 400; a 200 for it fails Low", async () => {
    const batch = (req: any) => String(req.body).startsWith("[");
    let rows = await run("6-5", (req) => (batch(req) ? { status: 200, body: "[]" } : { status: 400 }));
    expect(rows.at(-1)).toMatchObject({ verdict: "fail", severity: "Low" });
    rows = await run("6-5", (req) => ({ status: batch(req) ? 400 : 413 }));
    expect(rows.at(-1).verdict).toBe("pass");
  });
});

describe("the JIN procedure and the runner have the same 40 cases", () => {
  it("every case ID in docs/dynamic/jin-procedure.md has a runner case, and back", async () => {
    const md = readFileSync(join(__dirname, "..", "docs", "dynamic", "jin-procedure.md"), "utf8");
    const doc = new Set([...md.matchAll(/^\| (\d-\d) \|/gm)].map((m) => m[1]));
    // @ts-ignore
    const { rateLimitCase } = await import("../dynamic/cases/jin.mjs");
    const code = new Set([...unpaidCases, ...paidCases, rateLimitCase].map((c: any) => c.id));
    expect(doc.size).toBe(40);
    expect([...code].sort()).toEqual([...doc].sort());
  });
});

describe("results", () => {
  it("a second run on the same day does not overwrite the first", async () => {
    const out = tmp();
    const cases = { unpaidCases: [], paidCases: [], rateLimitCase: unpaidCases[0] };
    const a = await runCheck({ host: "jin.x402jp.com", out }, { cases, send: async () => ({}), log: quiet });
    const b = await runCheck({ host: "jin.x402jp.com", out }, { cases, send: async () => ({}), log: quiet });
    expect(b.file).not.toBe(a.file);
    expect(b.file).toMatch(/-2\.md$/);
  });
});
