/** Results: one Markdown row per request, under docs/dynamic/results/<host>-<date>.md. */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { BODY_HEAD } from "./http.mjs";
import { redactHeaders, scrub, short } from "./redact.mjs";

export const VERDICTS = { pass: "満たした", fail: "満たさない", none: "対象なし", na: "実行できない" };

/** 2026-12-15 21:04:05 JST */
export function jst(date = new Date()) {
  const d = new Date(date.getTime() + 9 * 3600_000);
  return d.toISOString().replace("T", " ").slice(0, 19) + " JST";
}
export const jstDate = (date = new Date()) => new Date(date.getTime() + 9 * 3600_000).toISOString().slice(0, 10);

const cell = (v) =>
  String(v ?? "")
    .replace(/\\/g, "\\\\")
    .replace(/\|/g, "\\|")
    .replace(/\r?\n/g, " ")
    .trim();

export function describeRequest(req) {
  const h = redactHeaders(req.headers ?? {});
  const hs = Object.entries(h)
    .map(([k, v]) => `${k}: ${v}`)
    .join("; ");
  const body = req.body === undefined ? "" : ` body(${Buffer.byteLength(String(req.body))}B): ${short(String(req.body).slice(0, 60))}`;
  return `${req.method ?? "GET"} ${req.path}${hs ? ` [${hs}]` : ""}${body}`;
}

export function solscan(sig, network) {
  const devnet = /EtWTRABZaYq6iMfeYKouRu166VU2xqa1|devnet/.test(network ?? "");
  return `https://solscan.io/tx/${sig}${devnet ? "?cluster=devnet" : ""}`;
}

/** A row from a request/response pair. */
export function row({ id, title, at = new Date(), request, response, verdict, severity, code, note, tx }) {
  const pr = response?.paymentResponse;
  const sig = tx ?? (pr && typeof pr.transaction === "string" && pr.transaction ? pr.transaction : undefined);
  return {
    id,
    title,
    at: jst(at),
    request: request ? describeRequest(request) : "",
    status: response ? (response.status || `error: ${response.error}`) : "",
    bodyHead: response ? (response.body ?? "").slice(0, BODY_HEAD) : "",
    paymentResponse: pr ? JSON.stringify({ success: pr.success, transaction: pr.transaction ? short(pr.transaction) : undefined, network: pr.network, errorReason: pr.errorReason }) : "",
    reason: response?.reason ?? "",
    tx: sig ? `${short(sig)} ${solscan(sig, pr?.network)}` : "",
    verdict: VERDICTS[verdict] ?? verdict,
    severity: verdict === "fail" ? severity ?? "要確認" : "",
    code: verdict === "fail" ? code ?? "" : "",
    note: note ?? "",
  };
}

const COLUMNS = [
  ["id", "ID"],
  ["at", "実行日時"],
  ["request", "送ったリクエスト"],
  ["status", "HTTP"],
  ["bodyHead", "本文の先頭"],
  ["paymentResponse", "PAYMENT-RESPONSE"],
  ["reason", "拒否理由・error"],
  ["tx", "取引署名・Solscan"],
  ["verdict", "判定"],
  ["severity", "重大度"],
  ["code", "該当箇所"],
  ["note", "メモ"],
];

/**
 * One verdict per case: any 満たさない wins; else 満たした if any row passed; else 対象なし if any row
 * had nothing to check; else 実行できない. 対象なし is never counted as 満たした.
 */
export function caseCounts(rows) {
  const counts = { 満たした: 0, 満たさない: 0, 対象なし: 0, 実行できない: 0 };
  for (const id of new Set(rows.map((r) => r.id))) {
    const vs = rows.filter((r) => r.id === id).map((r) => r.verdict);
    const v = vs.includes("満たさない") ? "満たさない" : vs.includes("満たした") ? "満たした" : vs.includes("対象なし") ? "対象なし" : "実行できない";
    counts[v]++;
  }
  return counts;
}

export function toMarkdown({ target, startedAt, rows, summary, notes = [] }, secrets = []) {
  const counts = caseCounts(rows);
  const lines = [
    `# 動的検証の結果：${target.host}`,
    "",
    `- 実行：${jst(startedAt)}`,
    `- 手順書：${target.procedure ?? "-"}`,
    `- ケース単位の件数：満たした ${counts["満たした"]} / 満たさない ${counts["満たさない"]} / 対象なし ${counts["対象なし"]} / 実行できない ${counts["実行できない"]}`,
    ...(summary ? [`- ${summary}`] : []),
    ...notes.map((n) => `- ${n}`),
    "",
    `| ${COLUMNS.map((c) => c[1]).join(" | ")} |`,
    `| ${COLUMNS.map(() => "---").join(" | ")} |`,
    ...rows.map((r) => `| ${COLUMNS.map(([k]) => cell(r[k])).join(" | ")} |`),
    "",
  ];
  return scrub(lines.join("\n"), secrets);
}

export function writeResults(file, data, secrets = []) {
  mkdirSync(dirname(file), { recursive: true });
  const md = toMarkdown(data, secrets);
  writeFileSync(file, md);
  return md;
}
