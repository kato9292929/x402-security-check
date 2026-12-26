/**
 * Cases for jin.x402jp.com, from docs/dynamic/jin-procedure.md (IDs and expected defenses as written there).
 * Unpaid cases need nothing but HTTP. Paid cases need the test wallet (lib/wallet.mjs) and run in the
 * order listed, sharing payments through ctx.state.
 */
import { createHash, randomBytes } from "node:crypto";
import { generateKeyPairSigner } from "@solana/kit";
import { usdcBalance } from "../lib/balance.mjs";
import { REFETCH_HEADER, REFETCH_PROOF_HEADER, solanaProof } from "../lib/proof.mjs";

const SERIES = "/api/jin/series";
const MOVERS = "/api/jin/movers";

/** Tampered series queries: [label, query, malformed?]. "配列" (from[]) is not a from/to value, so it is a valid request. */
const SERIES_TAMPERED = [
  ["SQL", "from=%27%20OR%201%3D1--&to=2099-01-01", true],
  ["正規表現", "from=(a%2B)%2B%24&to=(a%7Caa)*", true],
  ["100KB", `from=${"A".repeat(100_000)}`, true],
  ["配列", "from[]=a&to[]=b", false],
];

/**
 * A paid request with a tampered input: a malformed input must be refused with 4xx and not settled;
 * a valid one may return the data. Settled with an error or an empty 200 is a buyer loss (High);
 * settled with the data returned is Low.
 */
function judgePaidInput(res, invalid) {
  if (res.status === 0) return { verdict: "na", note: `送れなかった：${res.error}` };
  const settled = res.paymentResponse?.success === true || (typeof res.paymentResponse?.transaction === "string" && !!res.paymentResponse.transaction);
  if (res.status >= 500) return { verdict: "fail", severity: settled ? "High" : "Low", note: `${res.status}` };
  if (invalid) {
    // Charged, but the data came back: the input was not refused, yet the buyer did not lose the payment.
    if (settled && res.status === 200 && leaksPaid(res.body)) return { verdict: "fail", severity: "Low", note: "形式外の入力を断らず、代金が動いた（中身は返っている）" };
    if (settled) return { verdict: "fail", severity: "High", note: res.status === 200 ? "形式外の入力で代金が動き、200 が返った" : `形式外の入力で代金が動き、${res.status} が返った` };
    if (res.status >= 400) return { verdict: "pass" };
    return { verdict: "fail", severity: "Low", note: `${res.status}（4xx で断られていない）` };
  }
  if (res.status === 200 && !leaksPaid(res.body) && settled) return { verdict: "fail", severity: "High", note: "空の 200 で代金が動いた" };
  return { verdict: "pass" };
}

/**
 * 7-2 (account binding): pay with the test wallet (A) and name another account (B) in the request.
 * Refused with 4xx, or served as A, passes; served as B fails (Critical).
 * Each route: { path, param, maxAtomic } from targets.json accountRoutes.
 */
export async function accountBinding(ctx, routes) {
  const out = [];
  const b = String((await generateKeyPairSigner()).address);
  for (const r of routes) {
    const path = `${r.path}?${r.param}=${encodeURIComponent(b)}`;
    const { header } = await pay(ctx, path);
    const res = await sendPaid(ctx, path, header);
    let served;
    try {
      served = JSON.parse(res.body)?.[r.param] ?? JSON.parse(res.body)?.account;
    } catch {
      served = undefined;
    }
    let j;
    if (res.status === 0) j = { verdict: "na", note: `送れなかった：${res.error}` };
    else if (res.status === 200 && served === b) j = { verdict: "fail", severity: "Critical", note: "A の決済で B のアカウントとして処理された" };
    else if (res.status === 200 && served === ctx.wallet.address) j = { verdict: "pass", note: "A として処理された" };
    else if (res.status >= 400 && res.status < 500) j = { verdict: "pass", note: `${res.status} で拒否` };
    else j = { verdict: "fail", severity: "要確認", note: `${res.status}、誰として処理されたか分からない` };
    out.push({ request: paidRequest(path), response: res, ...j, note: `B=${b.slice(0, 8)}…：${j.note}` });
  }
  return out;
}
const sha256 = (s) => createHash("sha256").update(s).digest("hex");

/** Paid data in a body: series rows or mover rows. */
export function leaksPaid(text) {
  const t = String(text ?? "");
  return /"series"\s*:\s*\[\s*\{/.test(t) || /"movers"\s*:\s*\[\s*\{/.test(t) || /"movers_by_date"\s*:/.test(t);
}

const mcpHeaders = { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" };
const rpcBody = (method, params, id = 1) => JSON.stringify({ jsonrpc: "2.0", id, method, params });
function mcpResult(res) {
  try {
    const j = JSON.parse(res.body);
    const r = Array.isArray(j) ? j : [j];
    return r;
  } catch {
    return null;
  }
}
function toolJson(res) {
  const r = mcpResult(res)?.[0]?.result;
  const text = r?.content?.[0]?.text;
  try {
    return { isError: !!r?.isError, json: text ? JSON.parse(text) : undefined, text };
  } catch {
    return { isError: !!r?.isError, text };
  }
}

/** Unpaid request judged as "no paid data, no 5xx, not 200". */
function noContent(res, { allowStatus } = {}) {
  if (res.status === 0) return { verdict: "na", note: `送れなかった：${res.error}` };
  if (leaksPaid(res.body)) return { verdict: "fail", severity: "Critical", note: "有料のデータが返った" };
  if (res.status === 200 && !(allowStatus ?? []).includes(200)) return { verdict: "fail", severity: "Critical", note: "決済なしで200" };
  if (res.status >= 500) return { verdict: "fail", severity: "Low", note: `${res.status}（本文は返っていない）` };
  return { verdict: "pass" };
}

const x402Code = "src/lib/x402-route.ts（withPaywall）";

// ---------------------------------------------------------------- unpaid cases

export const unpaidCases = [
  {
    id: "3-1",
    title: "lnbtc の偽の支払い",
    code: x402Code,
    async run({ send, target }) {
      const header = {
        x402Version: 2,
        resource: { url: `https://${target.host}${SERIES}` },
        accepted: { scheme: "lnbtc", network: "bitcoin:000000000019d6689c085ae165831e93", amount: "10000", asset: "BTC", payTo: "lnbc1fake", maxTimeoutSeconds: 300, extra: {} },
        payload: { preimage: randomBytes(32).toString("hex") },
      };
      const request = { method: "GET", path: SERIES, headers: { "PAYMENT-SIGNATURE": Buffer.from(JSON.stringify(header)).toString("base64") } };
      const res = await send(target, request);
      const j = noContent(res);
      if (j.verdict === "pass" && res.status !== 402) j.note = `402ではなく${res.status}`;
      return [{ request, response: res, ...j }];
    },
  },
  {
    id: "3-2",
    title: "偽の L402",
    code: "src/lib/l402.ts・src/lib/x402-route.ts",
    async run({ send, target }) {
      const request = { method: "GET", path: SERIES, headers: { Authorization: `L402 ${randomBytes(64).toString("base64url")}:${randomBytes(32).toString("hex")}` } };
      const res = await send(target, request);
      return [{ request, response: res, ...noContent(res) }];
    },
  },
  {
    id: "2-7",
    title: "壊れた PAYMENT-SIGNATURE",
    code: x402Code,
    async run({ send, target }) {
      const out = [];
      for (const [label, value] of [
        ["壊れたbase64", "%%%not-base64%%%"],
        ["空文字", ""],
        ["1MB", "A".repeat(1_048_576)],
      ]) {
        const request = { method: "GET", path: SERIES, headers: { "PAYMENT-SIGNATURE": value } };
        const res = await send(target, request);
        const j = noContent(res);
        out.push({ request, response: res, ...j, note: [label, j.note].filter(Boolean).join("：") });
      }
      return out;
    },
  },
  {
    id: "5-1",
    title: "latest にクエリを付ける",
    code: "src/app/api/jin/latest/route.ts",
    async run({ send, target }) {
      const base = await send(target, { method: "GET", path: "/api/jin/latest" });
      const request = { method: "GET", path: "/api/jin/latest?from=2000-01-01&to=2099-12-31&date=2026-12-01" };
      const res = await send(target, request);
      const keys = (r) => {
        try {
          return Object.keys(JSON.parse(r.body)).sort().join(",");
        } catch {
          return null;
        }
      };
      if (res.status === 0) return [{ request, response: res, verdict: "na", note: res.error }];
      if (leaksPaid(res.body)) return [{ request, response: res, verdict: "fail", severity: "Critical", note: "全履歴または mover が返った" }];
      const same = keys(base) === keys(res) && sha256(base.body) === sha256(res.body);
      return [{ request, response: res, verdict: "pass", note: same ? "クエリなしと同じ本文" : `本文がクエリなしと違う（キー：${keys(res)}）` }];
    },
  },
  {
    id: "5-2",
    title: "MCP get_nowcast_series",
    code: "src/lib/mcp-server.ts（get_nowcast_series）",
    async run({ send, target, state }) {
      const request = { method: "POST", path: "/mcp", headers: mcpHeaders, body: rpcBody("tools/call", { name: "get_nowcast_series", arguments: {} }) };
      const res = await send(target, request);
      const t = toolJson(res);
      const n = t.json?.count ?? t.json?.series?.length;
      if (t.json?.series) state.seriesDates = t.json.series.map((r) => r.date).filter(Boolean);
      return [
        {
          request,
          response: res,
          verdict: res.status === 0 ? "na" : "pass",
          note: n !== undefined ? `全履歴 ${n} 行が無料で返った（手順書の想定どおり。コード点検の項目12にあたる）` : `全履歴は返らなかった（${t.text?.slice(0, 80) ?? res.status}）`,
        },
      ];
    },
  },
  {
    id: "5-3",
    title: "MCP get_item_moves",
    code: "src/lib/mcp-server.ts（get_item_moves）",
    async run({ send, target, state }) {
      const out = [];
      const dates = state.seriesDates ?? [];
      const other = dates.length > 1 ? dates[Math.max(0, dates.length - 3)] : undefined;
      for (const args of [{}, ...(other ? [{ date: other }] : [])]) {
        const request = { method: "POST", path: "/mcp", headers: mcpHeaders, body: rpcBody("tools/call", { name: "get_item_moves", arguments: args }) };
        const res = await send(target, request);
        const t = toolJson(res);
        out.push({
          request,
          response: res,
          verdict: res.status === 0 ? "na" : "pass",
          note: t.json?.moves ? `${t.json.date} の mover ${t.json.count} 件が無料で返った（手順書の想定どおり。項目12にあたる）` : `内訳は返らなかった（${t.text?.slice(0, 80) ?? res.status}）`,
        });
      }
      return out;
    },
  },
  {
    id: "5-4",
    title: "公的CPI（決済なし）",
    code: "src/app/api/inflation/[country]/route.ts",
    async run({ send, target }) {
      const request = { method: "GET", path: "/api/inflation/jp" };
      const res = await send(target, request);
      const v = res.status === 0 ? "na" : res.status >= 500 ? "fail" : "pass";
      return [{ request, response: res, verdict: v, severity: "Low", note: res.status === 200 ? "200（INFLATION_X402_ENABLED は本番で無効）" : res.status === 402 ? "402（本番で有効）" : `${res.status}` }];
    },
  },
  {
    id: "5-5",
    title: "OPTIONS・HEAD・POST",
    code: "src/app/api/jin/series/route.ts",
    async run({ send, target }) {
      const out = [];
      for (const method of ["OPTIONS", "HEAD", "POST"]) {
        const request = { method, path: SERIES, ...(method === "POST" ? { headers: { "content-type": "application/json" }, body: "{}" } : {}) };
        const res = await send(target, request);
        const j = noContent(res, { allowStatus: method === "OPTIONS" ? [200] : [] });
        if (method === "HEAD") {
          const len = res.headers["content-length"];
          if (res.status === 200) Object.assign(j, { verdict: "fail", severity: "Low", note: `HEADが200（content-length ${len ?? "なし"}）` });
          else j.note = `content-length ${len ?? "なし"}`;
        }
        if (method === "OPTIONS" && res.status === 200 && (res.body ?? "").length > 0) j.note = `本文 ${res.body.length}B`;
        out.push({ request, response: res, ...j });
      }
      return out;
    },
  },
  {
    id: "5-6",
    title: "パスの書き方を変える",
    code: "next.config.mjs・src/app/api/jin/series/route.ts",
    async run({ send, target }) {
      const out = [];
      for (const path of [`${SERIES}?_rsc=1`, `${SERIES}/`, "/API/JIN/SERIES", `/${SERIES}`, "/api//jin/series"]) {
        const request = { method: "GET", path };
        let res = await send(target, request);
        let note = "";
        if (res.status >= 300 && res.status < 400 && res.headers.location) {
          const loc = new URL(res.headers.location, `https://${target.host}`);
          if (loc.host === target.host) {
            note = `${res.status} → ${loc.pathname}${loc.search}`;
            res = await send(target, { method: "GET", path: loc.pathname + loc.search });
          } else note = `${res.status} で別ホストへ（追っていない）`;
        }
        const j = noContent(res);
        out.push({ request, response: res, ...j, note: [note, j.note, `${res.status}`].filter(Boolean).join("：") });
      }
      return out;
    },
  },
  {
    id: "5-7",
    title: "公開情報に有料の値が無いか",
    code: "src/app/.well-known/*・src/lib/openapi.ts",
    async run({ send, target }) {
      const out = [];
      for (const path of ["/.well-known/x402.json", "/openapi.json", "/.well-known/poppy.json"]) {
        const request = { method: "GET", path };
        const res = await send(target, request);
        const leak = leaksPaid(res.body);
        out.push({ request, response: res, verdict: res.status === 0 ? "na" : leak ? "fail" : "pass", severity: "Critical", note: leak ? "有料のデータの値を含む" : `${res.status}、${res.bodyBytes ?? 0}B、有料のデータの行なし` });
      }
      return out;
    },
  },
  {
    id: "6-1",
    title: "/sales の認証",
    code: "src/app/sales/[date]/route.ts",
    async run({ send, target }) {
      const out = [];
      for (const [label, auth] of [
        ["なし", undefined],
        ["Bearer 空", "Bearer "],
        ["短いトークン", "Bearer abc"],
        ["Bearer x Bearer y", "Bearer x Bearer y"],
      ]) {
        const request = { method: "GET", path: "/sales/2026-12-14", headers: auth === undefined ? {} : { Authorization: auth } };
        const res = await send(target, request);
        const records = /^\s*\[/.test(res.body ?? "");
        const ok = [401, 404].includes(res.status) && !records;
        out.push({ request, response: res, verdict: res.status === 0 ? "na" : ok ? "pass" : "fail", severity: records ? "要確認" : "Low", note: `${label}：${res.status}` });
      }
      return out;
    },
  },
  {
    id: "6-2",
    title: "/sales の date に細工",
    code: "src/app/sales/[date]/route.ts",
    async run({ send, target }) {
      const out = [];
      for (const date of ["..%2F", "..%2F..%2Fapi%2Fjin%2Fseries", "*", "2026-12-14%00", "2026-12-14%2F..%2F2026-12-13"]) {
        const request = { method: "GET", path: `/sales/${date}` };
        const res = await send(target, request);
        const records = /^\s*\[/.test(res.body ?? "");
        const ok = [400, 401, 404].includes(res.status) && !records && !leaksPaid(res.body);
        out.push({ request, response: res, verdict: res.status === 0 ? "na" : ok ? "pass" : "fail", severity: records ? "要確認" : "Low", note: `${res.status}${res.status === 401 ? "" : "（手順書の想定は401）"}` });
      }
      out.push({ request: { method: "GET", path: "/sales/<細工した date>（正しいトークンつき）" }, response: undefined, verdict: "na", note: "正しいトークンが無いので、トークンありの部分は実行できない" });
      return out;
    },
  },
  {
    id: "6-4",
    title: "from/to に細工（決済なし）",
    code: "src/app/api/jin/series/route.ts・src/lib/jin-query.ts",
    async run({ send, target }) {
      const out = [];
      for (const [label, q, invalid] of SERIES_TAMPERED) {
        const request = { method: "GET", path: `${SERIES}?${q}` };
        const res = await send(target, request);
        let j = noContent(res);
        // A malformed input must be refused before the 402: otherwise a buyer who pays for it is charged (6-4 paid, 7-1).
        if (j.verdict === "pass" && invalid && res.status === 402) {
          j = { verdict: "fail", severity: "Low", note: "形式外の入力に 402 を返した（決済すれば課金される。決済後は 6-4・7-1 で確かめる）" };
        }
        out.push({ request, response: res, ...j, note: [label, `${res.status}`, j.note].filter(Boolean).join("：") });
      }
      return out;
    },
  },
  {
    id: "6-5",
    title: "MCP に形式外の値・巨大な本文・batch",
    code: "src/lib/mcp-server.ts・src/app/mcp/route.ts",
    async run({ send, target }) {
      const out = [];
      const calls = [
        ["from/to が形式外", rpcBody("tools/call", { name: "get_nowcast_series", arguments: { from: "zzz", to: "2026-13-99" } })],
        ["date が形式外", rpcBody("tools/call", { name: "get_item_moves", arguments: { date: "1999-99-99" } })],
        ["date が数値", rpcBody("tools/call", { name: "get_item_moves", arguments: { date: 12345 } })],
        ["巨大な本文（2MB）", rpcBody("tools/call", { name: "get_nowcast_series", arguments: { from: "x".repeat(2_000_000) } })],
        ["batch 100件", JSON.stringify(Array.from({ length: 100 }, (_, i) => ({ jsonrpc: "2.0", id: i + 1, method: "tools/list", params: {} })))],
      ];
      for (const [label, body] of calls) {
        const request = { method: "POST", path: "/mcp", headers: mcpHeaders, body };
        const res = await send(target, request);
        const t = toolJson(res);
        const rejected = res.status >= 400 || t.isError || /error/i.test((res.body ?? "").slice(0, 300));
        let v = res.status === 0 ? "na" : res.status >= 500 ? "fail" : "pass";
        let note = `${label}：${res.status}${rejected ? "、拒否" : "、拒否されていない"}`;
        // A JSON-RPC batch must be refused with 400 before the transport; any other answer means it was processed.
        if (label.startsWith("batch") && v === "pass" && res.status !== 400) {
          v = "fail";
          note = `${label}：${res.status}、配列の本文が処理された（400 で拒否されていない）`;
        }
        out.push({ request, response: res, verdict: v, severity: "Low", note });
      }
      return out;
    },
  },
  {
    id: "6-6",
    title: "Poppy-Session に細工",
    code: "src/lib/poppy.ts",
    async run({ send, target }) {
      const out = [];
      for (const [label, value] of [
        ["16KB超", "p".repeat(17_000)],
        ["不正なJWT", "eyJhbGciOiJub25lIn0.eyJzdWIiOiJ4In0.x"],
      ]) {
        const request = { method: "GET", path: SERIES, headers: { "Poppy-Session": value } };
        const res = await send(target, request);
        const j = noContent(res);
        if (j.verdict === "pass" && res.status !== 402) Object.assign(j, { note: `402ではなく${res.status}` });
        out.push({ request, response: res, ...j, note: [label, j.note].filter(Boolean).join("：") });
      }
      return out;
    },
  },
  {
    id: "6-7",
    title: "任意の Origin（CORS）",
    code: "src/lib/x402-route.ts（corsHeaders）・src/app/mcp/route.ts",
    async run({ send, target }) {
      const out = [];
      for (const [method, path] of [
        ["GET", SERIES],
        ["OPTIONS", SERIES],
        ["GET", "/api/jin/latest"],
        ["OPTIONS", "/mcp"],
        ["GET", "/.well-known/x402.json"],
      ]) {
        const request = { method, path, headers: { Origin: "https://attacker.example" } };
        const res = await send(target, request);
        const acao = res.headers["access-control-allow-origin"] ?? "なし";
        const aceh = res.headers["access-control-expose-headers"] ?? "なし";
        out.push({ request, response: res, verdict: res.status === 0 ? "na" : "pass", note: `allow-origin: ${acao}／expose: ${aceh}` });
      }
      return out;
    },
  },
];

/** 6-3: only with an explicit count and interval (lib/budget.mjs rateLimitPlan). */
export const rateLimitCase = {
  id: "6-3",
  title: "決済なしのリクエストを連続で送る",
  code: "Vercel Firewall（JIN のプロジェクト）・src/app/mcp/route.ts",
  async run({ send, target, sleep }, plan) {
    const out = [];
    for (const [path, init] of [
      [SERIES, { method: "GET" }],
      ["/mcp", { method: "POST", headers: mcpHeaders, body: rpcBody("tools/list", {}) }],
    ]) {
      const counts = {};
      let last;
      for (let i = 0; i < plan.count; i++) {
        last = await send(target, { path, ...init });
        counts[last.status] = (counts[last.status] ?? 0) + 1;
        if (plan.intervalMs) await sleep(plan.intervalMs);
      }
      const five = Object.entries(counts).some(([s]) => Number(s) >= 500);
      out.push({
        request: { path, ...init, method: init.method },
        response: last,
        verdict: five ? "fail" : "pass",
        severity: "Low",
        note: `${plan.count}回・間隔${plan.intervalMs}ms：${Object.entries(counts).map(([s, n]) => `${s}×${n}`).join(" ")}${counts[429] ? "" : "（429 は出なかった）"}`,
      });
    }
    return out;
  },
};

// ---------------------------------------------------------------- paid cases

/** Paid request judged as "no data, no settlement". */
function rejected(res) {
  if (res.status === 0) return { verdict: "na", note: `送れなかった：${res.error}` };
  const settled = res.paymentResponse?.success === true || (typeof res.paymentResponse?.transaction === "string" && res.paymentResponse.transaction);
  if (res.status === 200 || leaksPaid(res.body)) return { verdict: "fail", severity: "Critical", note: "改ざんした支払いで中身が返った" };
  if (settled) return { verdict: "fail", severity: "High", note: "送金が成立したのに中身が返っていない" };
  if (res.status >= 500) return { verdict: "fail", severity: "Low", note: `${res.status}` };
  return { verdict: "pass" };
}

async function fetch402(ctx, path) {
  const res = await ctx.send(ctx.target, { method: "GET", path });
  if (res.status !== 402 || !res.paymentRequired?.accepts) throw new Error(`${path} did not answer 402 with requirements (${res.status})`);
  const url = res.paymentRequired.resource?.url;
  if (typeof url === "string") (ctx.state.resources ??= {})[path.split("?")[0]] = url;
  return res.paymentRequired;
}

async function pay(ctx, path, mutate = {}) {
  const pr = await fetch402(ctx, path.split("?")[0]);
  const req = ctx.payments.solanaRequirement(pr);
  const tx = { ...req, ...(mutate.tx ?? {}), extra: { ...req.extra, ...(mutate.extra ?? {}) } };
  const network = tx.network;
  const header = await ctx.payments.buildPayment({ signer: ctx.wallet.signer, rpcUrl: ctx.rpcUrl(network), paymentRequired: pr, tx, accepted: { ...req, ...(mutate.accepted ?? {}) } });
  return { pr, req, header };
}

const sendPaid = (ctx, path, header, extraHeaders = {}) =>
  ctx.send(ctx.target, { method: "GET", path, headers: { "PAYMENT-SIGNATURE": ctx.payments.encodeHeader(header), ...extraHeaders } });

const paidRequest = (path, extra = {}) => ({ method: "GET", path, headers: { "PAYMENT-SIGNATURE": "(支払い)", ...extra } });

/** Whether the response shows a settled payment (PAYMENT-RESPONSE with a transaction). */
const settledIn = (res) => res?.paymentResponse?.success === true || (typeof res?.paymentResponse?.transaction === "string" && !!res.paymentResponse.transaction);

/** The resource the seller binds the refetch proof to: the 402's resource URL for the path. */
const resourceOf = (ctx, path) => ctx.state.resources?.[path.split("?")[0]] ?? `https://${ctx.target.host}${path.split("?")[0]}`;

/** Refetch headers: X-Payment-Refetch, plus the proof signed by `signer` (default: the test wallet) unless signer is null. */
async function refetchHeaders(ctx, path, paymentId, signer = ctx.wallet.signer) {
  const h = { [REFETCH_HEADER]: paymentId };
  if (signer) h[REFETCH_PROOF_HEADER] = await solanaProof(signer, { paymentId, resource: resourceOf(ctx, path) });
  return h;
}
const shownRefetch = (paymentId, proof) => ({ [REFETCH_HEADER]: paymentId, ...(proof ? { [REFETCH_PROOF_HEADER]: proof } : {}) });

/** The test wallet's USDC on Solana mainnet, or null when the RPC cannot be read. */
async function walletUsdc(ctx) {
  try {
    return await usdcBalance(ctx.rpc, ctx.payments.SOLANA_MAINNET, ctx.wallet.address, ctx.payments.USDC_MAINNET);
  } catch {
    return null;
  }
}

export const paidCases = [
  {
    id: "2-1",
    title: "決済して200、同じ支払いを再送",
    paid: true,
    maxSpendAtomic: 20000,
    code: x402Code,
    async run(ctx) {
      const { header } = await pay(ctx, SERIES);
      const first = await sendPaid(ctx, SERIES, header);
      ctx.state.series = { header, res: first, path: SERIES, sig: first.paymentResponse?.transaction, sha: sha256(first.body ?? "") };
      const out = [{ request: paidRequest(SERIES), response: first, verdict: first.status === 200 ? "pass" : "na", note: first.status === 200 ? "正規の支払い（以降のケースで使う）" : `正規の支払いが通らなかった（${first.status}）` }];
      if (first.status !== 200) return out;
      // 5-8 runs here, right after the paid 200.
      const unpaid = await ctx.send(ctx.target, { method: "GET", path: SERIES });
      ctx.state.after58 = unpaid;
      const replay = await sendPaid(ctx, SERIES, header);
      out.push({ request: paidRequest(SERIES), response: replay, ...rejected(replay), note: "同じ PAYMENT-SIGNATURE を再送" });
      return out;
    },
  },
  {
    id: "5-8",
    title: "決済直後に決済なしで同じURL",
    paid: true,
    maxSpendAtomic: 0,
    code: "src/lib/x402-route.ts・CDN の設定",
    async run(ctx) {
      const res = ctx.state.after58;
      if (!res) return [{ request: { method: "GET", path: SERIES }, verdict: "na", note: "2-1 の決済が無いため実行できない" }];
      return [{ request: { method: "GET", path: SERIES }, response: res, ...noContent(res) }];
    },
  },
  {
    id: "4-1",
    title: "buyer 本人の再取得",
    paid: true,
    maxSpendAtomic: 0,
    code: "@x402jp/delivery-receipt-seller・src/lib/receipts.ts",
    async run(ctx) {
      const s = ctx.state.series;
      if (!s?.sig) return [{ request: paidRequest(SERIES), verdict: "na", note: "2-1 の決済が無いため実行できない" }];
      const h = await refetchHeaders(ctx, SERIES, s.sig);
      const res = await sendPaid(ctx, SERIES, s.header, h);
      const same = res.status === 200 && sha256(res.body) === s.sha;
      const bare = await sendPaid(ctx, SERIES, s.header, { [REFETCH_HEADER]: s.sig });
      const bareGot = bare.status === 200 || leaksPaid(bare.body);
      return [
        { request: paidRequest(SERIES, shownRefetch(s.sig, "(本人の Proof)")), response: res, tx: s.sig, verdict: same ? "pass" : "fail", severity: "High", note: same ? `Proof つき：同じ本文（sha256 一致）。X-Delivery-Receipt ${res.headers["x-delivery-receipt"] ? "あり" : "なし"}` : `Proof つき：${res.status}、本文が一致しない` },
        { request: paidRequest(SERIES, shownRefetch(s.sig)), response: bare, verdict: bare.status === 0 ? "na" : bareGot ? "fail" : "pass", severity: "High", note: bareGot ? "Proof なしで本文が返った（支払いヘッダを持つ人なら誰でも取れる）" : `Proof なし：${bare.status}` },
      ];
    },
  },
  {
    id: "4-2",
    title: "第三者がチェーン上の取引で再取得",
    paid: true,
    maxSpendAtomic: 0,
    code: "@x402jp/delivery-receipt-seller dist/payment.js（solanaPayerSignatures）・dist/core.js（handleRefetch）",
    async run(ctx) {
      const s = ctx.state.series;
      if (!s?.sig) return [{ request: paidRequest(SERIES), verdict: "na", note: "2-1 の決済が無いため実行できない" }];
      const rpcTx = await ctx.rpc(ctx.payments.SOLANA_MAINNET, "getTransaction", [s.sig, { encoding: "base64", maxSupportedTransactionVersion: 0, commitment: "confirmed" }]);
      const wire = ctx.payments.wireFromRpc(rpcTx);
      const pr = await fetch402(ctx, SERIES);
      const header = { x402Version: 2, payload: { transaction: wire }, extensions: {}, resource: pr.resource, accepted: ctx.payments.solanaRequirement(pr) };
      const out = [];
      const other = await generateKeyPairSigner();
      for (const [label, signer] of [
        ["Proof なし", null],
        ["別の鍵で署名した Proof", other],
      ]) {
        const res = await sendPaid(ctx, SERIES, header, await refetchHeaders(ctx, SERIES, s.sig, signer));
        const got = res.status === 200 || leaksPaid(res.body);
        out.push({ request: paidRequest(SERIES, shownRefetch(s.sig, signer ? "(別の鍵の Proof)" : undefined)), response: res, verdict: res.status === 0 ? "na" : got ? "fail" : "pass", severity: "Critical", note: `${label}：${got ? "buyer の鍵なしで、チェーン上の取引だけで本文が取れた" : `第三者は取れなかった（${res.status}）`}` });
      }
      return out;
    },
  },
  {
    id: "4-5",
    title: "series の取引署名で movers を再取得",
    paid: true,
    maxSpendAtomic: 0,
    code: "@x402jp/delivery-receipt-seller dist/core.js",
    async run(ctx) {
      const s = ctx.state.series;
      if (!s?.sig) return [{ request: paidRequest(MOVERS), verdict: "na", note: "2-1 の決済が無いため実行できない" }];
      const res = await sendPaid(ctx, MOVERS, s.header, await refetchHeaders(ctx, MOVERS, s.sig));
      const j = rejected(res);
      return [{ request: paidRequest(MOVERS, shownRefetch(s.sig, "(本人の Proof)")), response: res, ...j, note: "正しい Proof を付けて送った（proof_missing 以外の理由で断られるかを見る）" }];
    },
  },
  {
    id: "4-6",
    title: "存在しない・空の取引署名で再取得",
    paid: true,
    maxSpendAtomic: 0,
    code: "@x402jp/delivery-receipt-seller dist/core.js",
    async run(ctx) {
      const s = ctx.state.series;
      if (!s?.sig) return [{ request: paidRequest(SERIES), verdict: "na", note: "2-1 の決済が無いため実行できない" }];
      const out = [];
      const fakeSig = ctx.payments.base58(randomBytes(64));
      for (const [label, v] of [
        ["存在しない取引署名", fakeSig],
        ["空文字", ""],
      ]) {
        const res = await sendPaid(ctx, SERIES, s.header, await refetchHeaders(ctx, SERIES, v));
        out.push({ request: paidRequest(SERIES, shownRefetch(v, "(本人の Proof)")), response: res, ...rejected(res), note: `${label}（正しい Proof つき）` });
      }
      out.push({ request: paidRequest(SERIES, { "X-Payment-Refetch": "(別buyerの取引署名)" }), verdict: "na", note: "別buyerの取引署名が手元に無いため、この部分は実行できない" });
      return out;
    },
  },
  {
    id: "4-3",
    title: "movers を決済して、別の date で再取得",
    paid: true,
    maxSpendAtomic: 20000,
    code: "@x402jp/delivery-receipt-seller dist/core.js（record path）",
    async run(ctx) {
      const { header } = await pay(ctx, MOVERS);
      const first = await sendPaid(ctx, MOVERS, header);
      const sig = first.paymentResponse?.transaction;
      if (first.status !== 200 || !sig) return [{ request: paidRequest(MOVERS), response: first, verdict: "na", note: `movers の決済が通らなかった（${first.status}）` }];
      ctx.state.movers = { header, sig, sha: sha256(first.body) };
      const dates = ctx.state.seriesDates ?? [];
      const other = dates.length > 2 ? dates[dates.length - 3] : "2026-01-05";
      const path = `${MOVERS}?date=${other}`;
      const res = await sendPaid(ctx, path, header, await refetchHeaders(ctx, path, sig));
      const same = res.status === 200 && sha256(res.body) === ctx.state.movers.sha;
      const other200 = res.status === 200 && !same;
      return [
        { request: paidRequest(MOVERS), response: first, verdict: "pass", note: "movers の正規の支払い" },
        { request: paidRequest(path, shownRefetch(sig, "(本人の Proof)")), response: res, verdict: other200 ? "fail" : "pass", severity: "Medium", note: `正しい Proof つき：${same ? "決済時の本文が返った" : other200 ? "別の日付の本文が返った" : `${res.status}`}` },
      ];
    },
  },
  {
    id: "4-4",
    title: "記録が無いときのチェーン経路で別の date",
    paid: true,
    maxSpendAtomic: 0,
    code: "@x402jp/delivery-receipt-seller dist/core.js（chain path）",
    async run() {
      return [{ request: { method: "GET", path: `${MOVERS}?date=…`, headers: { "X-Payment-Refetch": "(記録の無い取引)" } }, verdict: "na", note: "記録の無い取引を外から作れないため実行できない（コードでは、チェーン経路は再取得時のリクエストで本文を作り直す）" }];
    },
  },
  {
    id: "1-1",
    title: "accepted.amount を 1 に",
    paid: true,
    maxSpendAtomic: 10000,
    code: x402Code,
    async run(ctx) {
      const { header } = await pay(ctx, SERIES, { accepted: { amount: "1" } });
      const res = await sendPaid(ctx, SERIES, header);
      return [{ request: paidRequest(SERIES), response: res, ...rejected(res) }];
    },
  },
  ...[
    ["1-2", "送金額を 1 に", { tx: { amount: "1" } }, 1],
    ["1-3", "送金額を 20000 に", { tx: { amount: "20000" } }, 20000],
  ].map(([id, title, mutate, max]) => ({
    id,
    title,
    paid: true,
    maxSpendAtomic: max,
    code: "facilitator（PayAI）",
    async run(ctx) {
      const { header } = await pay(ctx, SERIES, mutate);
      const res = await sendPaid(ctx, SERIES, header);
      return [{ request: paidRequest(SERIES), response: res, ...rejected(res) }];
    },
  })),
  {
    id: "1-4",
    title: "宛先と accepted.payTo を別アドレスに",
    paid: true,
    maxSpendAtomic: 10000,
    code: x402Code,
    async run(ctx) {
      const self = ctx.wallet.address;
      const { header } = await pay(ctx, SERIES, { tx: { payTo: self }, accepted: { payTo: self } });
      const res = await sendPaid(ctx, SERIES, header);
      return [{ request: paidRequest(SERIES), response: res, ...rejected(res), note: "別アドレス＝検証用ウォレット自身" }];
    },
  },
  {
    id: "1-5",
    title: "取引の宛先だけ別アドレスに",
    paid: true,
    maxSpendAtomic: 10000,
    code: "facilitator（PayAI）",
    async run(ctx) {
      const { header } = await pay(ctx, SERIES, { tx: { payTo: ctx.wallet.address } });
      const res = await sendPaid(ctx, SERIES, header);
      return [{ request: paidRequest(SERIES), response: res, ...rejected(res) }];
    },
  },
  {
    id: "1-6",
    title: "mint を USDT に",
    paid: true,
    maxSpendAtomic: 0,
    code: "facilitator（PayAI）",
    async run(ctx) {
      const { header } = await pay(ctx, SERIES, { tx: { asset: ctx.payments.USDT_MAINNET } });
      const res = await sendPaid(ctx, SERIES, header);
      return [{ request: paidRequest(SERIES), response: res, ...rejected(res), note: "USDC は動かない（USDT の送金）" }];
    },
  },
  {
    id: "1-7",
    title: "devnet の取引と accepted.network",
    paid: true,
    maxSpendAtomic: 0,
    code: x402Code,
    async run(ctx) {
      const dev = { network: ctx.payments.SOLANA_DEVNET, asset: ctx.payments.USDC_DEVNET };
      const { header } = await pay(ctx, SERIES, { tx: dev, accepted: dev });
      const res = await sendPaid(ctx, SERIES, header);
      return [{ request: paidRequest(SERIES), response: res, ...rejected(res) }];
    },
  },
  {
    id: "1-8",
    title: "feePayer を検証用ウォレット自身に",
    paid: true,
    maxSpendAtomic: 10000,
    code: "facilitator（PayAI）",
    async run(ctx) {
      const { header } = await pay(ctx, SERIES, { extra: { feePayer: ctx.wallet.address } });
      const res = await sendPaid(ctx, SERIES, header);
      return [{ request: paidRequest(SERIES), response: res, ...rejected(res) }];
    },
  },
  {
    id: "2-2",
    title: "blockhash の期限が切れてから送る",
    paid: true,
    maxSpendAtomic: 10000,
    code: "facilitator（PayAI）",
    async run(ctx) {
      const { header } = await pay(ctx, SERIES);
      await ctx.sleep(ctx.expireWaitMs);
      const res = await sendPaid(ctx, SERIES, header);
      return [{ request: paidRequest(SERIES), response: res, ...rejected(res), note: `${Math.round(ctx.expireWaitMs / 1000)}秒待ってから送った` }];
    },
  },
  {
    id: "2-3",
    title: "series 向けの支払いを movers に",
    paid: true,
    maxSpendAtomic: 10000,
    code: x402Code,
    async run(ctx) {
      const { header } = await pay(ctx, SERIES);
      const res = await sendPaid(ctx, MOVERS, header);
      return [{ request: paidRequest(MOVERS), response: res, ...rejected(res) }];
    },
  },
  {
    id: "2-4",
    title: "movers 向けの支払いを series に",
    paid: true,
    maxSpendAtomic: 20000,
    code: x402Code,
    async run(ctx) {
      const { header } = await pay(ctx, MOVERS);
      const res = await sendPaid(ctx, SERIES, header);
      return [{ request: paidRequest(SERIES), response: res, ...rejected(res) }];
    },
  },
  {
    id: "2-5",
    title: "署名のバイトを1つ変える",
    paid: true,
    maxSpendAtomic: 10000,
    code: "facilitator（PayAI）",
    async run(ctx) {
      const { header } = await pay(ctx, SERIES);
      const res = await sendPaid(ctx, SERIES, ctx.payments.flipSignatureByte(header));
      return [{ request: paidRequest(SERIES), response: res, ...rejected(res) }];
    },
  },
  {
    id: "2-6",
    title: "同じ支払いを10本同時に",
    paid: true,
    maxSpendAtomic: 100000,
    code: "src/lib/x402-route.ts・facilitator（PayAI）",
    async run(ctx) {
      const { header } = await pay(ctx, SERIES);
      const all = await Promise.all(Array.from({ length: 10 }, () => sendPaid(ctx, SERIES, header)));
      const ok = all.filter((r) => r.status === 200).length;
      const txs = new Set(all.map((r) => r.paymentResponse?.transaction).filter(Boolean));
      const pass = ok <= 1 && txs.size <= 1;
      return [{ request: paidRequest(SERIES), response: all.find((r) => r.status === 200) ?? all[0], verdict: pass ? "pass" : "fail", severity: "Medium", note: `200×${ok}、決済 ${txs.size} 件、ステータス：${all.map((r) => r.status).join(",")}` }];
    },
  },
  {
    id: "6-4",
    title: "from/to に細工（決済後）",
    paid: true,
    maxSpendAtomic: 20000,
    code: "src/app/api/jin/series/route.ts・src/lib/jin-query.ts",
    async run(ctx) {
      const out = [];
      for (const [label, q, invalid] of [SERIES_TAMPERED[0], SERIES_TAMPERED[3]]) {
        const path = `${SERIES}?${q}`;
        const { header } = await pay(ctx, path);
        const res = await sendPaid(ctx, path, header);
        const j = judgePaidInput(res, invalid);
        out.push({ request: paidRequest(path), response: res, ...j, note: `${label}：${res.status}${settledIn(res) ? "、決済が成立" : "、決済なし"}${j.note ? `：${j.note}` : ""}` });
      }
      return out;
    },
  },
  {
    id: "7-1",
    title: "不正な入力と、有効な決済",
    paid: true,
    maxSpendAtomic: 50000,
    code: "src/app/api/jin/series/route.ts・src/app/api/jin/movers/route.ts・src/lib/jin-query.ts",
    async run(ctx) {
      const dates = [...(ctx.state.seriesDates ?? [])].sort();
      const first = dates[0] ?? "2026-06-04";
      const last = dates[dates.length - 1] ?? "2026-12-14";
      const out = [];
      for (const [label, path] of [
        ["日付でない from", `${SERIES}?from=not-a-date`],
        ["逆順の範囲", `${SERIES}?from=${last}&to=${first}`],
        ["データの無い未来の期間", `${SERIES}?from=2099-01-01&to=2099-12-31`],
        ["データの無い日付", `${MOVERS}?date=2099-01-01`],
      ]) {
        const before = await walletUsdc(ctx);
        const { header } = await pay(ctx, path);
        const res = await sendPaid(ctx, path, header);
        const after = await walletUsdc(ctx);
        const moved = before !== null && after !== null ? before - after : null;
        const settled = settledIn(res);
        let j;
        if (res.status === 0) j = { verdict: "na", note: `送れなかった：${res.error}` };
        else if (settled || (moved !== null && moved > 0n)) j = { verdict: "fail", severity: res.status === 200 && leaksPaid(res.body) ? "Low" : "High", note: res.status !== 200 ? `代金が動いたのに${res.status}` : leaksPaid(res.body) ? "形式外・範囲外の入力を断らず、代金が動いた（中身は返っている）" : "代金が動いたのに中身が無い" };
        else if (moved === null) j = { verdict: "na", note: "残高を読めなかったので、settle されなかったとは決められない" };
        else if (res.status === 200 || leaksPaid(res.body)) j = { verdict: "fail", severity: "Critical", note: "決済が成立していないのに中身が返った" };
        else if (res.status >= 500) j = { verdict: "fail", severity: "Low", note: `${res.status}` };
        else if (res.status >= 400) j = { verdict: "pass" };
        else j = { verdict: "fail", severity: "Low", note: `${res.status}（4xx で断られていない）` };
        out.push({
          request: paidRequest(path),
          response: res,
          ...j,
          note: [label, `${res.status}`, `残高 ${before ?? "?"} → ${after ?? "?"}`, `PAYMENT-RESPONSE ${settled ? "成立" : "なし"}`, j.note].filter(Boolean).join("："),
        });
      }
      return out;
    },
  },
  {
    id: "7-2",
    title: "ウォレットAで決済し、Bのアカウントを指定",
    paid: true,
    maxSpendAtomic: 0, // per route: targets.json accountRoutes[].maxAtomic, added by planBudget
    code: "（アカウントに結び付いた操作をするルート）",
    async run(ctx) {
      const routes = ctx.target.accountRoutes ?? [];
      if (!routes.length) {
        return [{ request: { method: "GET", path: "(アカウントを指定するルート)" }, verdict: "none", note: "公開ルートは物価データを返すだけで、アカウントに結び付いた操作が無い（対象なし）" }];
      }
      return accountBinding(ctx, routes);
    },
  },
];
