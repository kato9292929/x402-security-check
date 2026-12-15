/**
 * Test doubles for the paid cases: a Solana RPC (mint accounts, blockhash), and a seller whose
 * requirement matching and facilitator checks follow @x402/core and the @x402/svm exact facilitator
 * (network, fee payer, signatures, mint, recipient ATA, exact amount, duplicate settlement).
 */
import { createHash, createPublicKey, generateKeyPairSync, verify as edVerify } from "node:crypto";
import { createServer } from "node:http";
import { findAssociatedTokenPda, TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import { getBase64Encoder, getTransactionDecoder } from "@solana/kit";
import { describeTransaction, SOLANA_MAINNET, USDC_MAINNET } from "../lib/payments.mjs";
import { reasonOf } from "../lib/http.mjs";
import { base58Decode, base58Encode } from "../lib/wallet.mjs";

export const FEE_PAYER = "CjNFTjvBhbJJd2B5ePPMHRLx1ELZpa8dwQgGL727eKww";
export const PAY_TO = "4s8XQC2WzRfgH8Xiep7ybnCW11VKRCMwxQF6jknx3VPf";
export const BLOCKHASH = "GfVcyD4kkTrj4bKc7WA9sZCin9JDbdT4Zkd3EittNR1W";

/** 64-byte Solana secret key (seed + public key) and its address. */
export function testKeypair() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const d = Buffer.from(privateKey.export({ format: "jwk" }).d, "base64url");
  const x = Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url");
  const bytes = Buffer.concat([d, x]);
  return { bytes, base58: base58Encode(bytes), address: base58Encode(x) };
}

/** JSON-RPC server answering getAccountInfo (a 6-decimal SPL mint for any address) and getLatestBlockhash. */
export async function startRpc() {
  const mint = Buffer.alloc(82);
  mint[44] = 6; // decimals
  mint[45] = 1; // initialized
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const j = JSON.parse(body);
      const reply = (result) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: j.id, result }));
      };
      if (j.method === "getAccountInfo")
        return reply({ context: { slot: 1 }, value: { data: [mint.toString("base64"), "base64"], executable: false, lamports: 1461600, owner: String(TOKEN_PROGRAM_ADDRESS), rentEpoch: 0, space: 82 } });
      if (j.method === "getLatestBlockhash") return reply({ context: { slot: 1 }, value: { blockhash: BLOCKHASH, lastValidBlockHeight: 100 } });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: j.id, error: { code: -32601, message: "not mocked" } }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}

const b64json = (o) => Buffer.from(JSON.stringify(o)).toString("base64");

function requirement(host, path, amount) {
  return {
    scheme: "exact",
    network: SOLANA_MAINNET,
    amount,
    asset: USDC_MAINNET,
    payTo: PAY_TO,
    maxTimeoutSeconds: 300,
    extra: { resource: `https://${host}${path}`, feePayer: FEE_PAYER },
  };
}

const sameRequirement = (a, b) =>
  ["scheme", "network", "amount", "asset", "payTo", "maxTimeoutSeconds"].every((k) => String(a?.[k]) === String(b?.[k])) &&
  JSON.stringify(a?.extra ?? {}) === JSON.stringify(b?.extra ?? {});

function validSignatures(b64) {
  const tx = getTransactionDecoder().decode(getBase64Encoder().encode(b64));
  const out = [];
  for (const [addr, sig] of Object.entries(tx.signatures)) {
    if (!sig || sig.every((b) => b === 0)) continue;
    const pub = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(base58Decode(addr)).toString("base64url") }, format: "jwk" });
    if (!edVerify(null, Buffer.from(tx.messageBytes), pub, Buffer.from(sig))) return { ok: false, sigs: [] };
    out.push(base58Encode(sig));
  }
  return { ok: true, sigs: out };
}

/** The seller + facilitator. `send(target, request)` returns the same shape as lib/http.mjs send(). */
export function mockSeller(host = "jin.x402jp.com") {
  const settled = new Set();
  const records = new Map();
  const seen = [];
  const reqs = { "/api/jin/series": requirement(host, "/api/jin/series", "10000"), "/api/jin/movers": requirement(host, "/api/jin/movers", "20000") };

  async function facilitator(payment, req) {
    if (payment.accepted.network !== req.network) return "invalid_exact_svm_network_mismatch";
    const t = describeTransaction(payment.payload.transaction);
    if (t.feePayer !== req.extra.feePayer) return "invalid_exact_svm_fee_payer_mismatch";
    const sig = validSignatures(payment.payload.transaction);
    if (!sig.ok) return "invalid_exact_svm_payload_signature_invalid";
    if (!t.transfer) return "invalid_exact_svm_payload_no_transfer_instruction";
    if (t.transfer.mint !== req.asset) return "invalid_exact_svm_payload_mint_mismatch";
    const [ata] = await findAssociatedTokenPda({ mint: req.asset, owner: req.payTo, tokenProgram: TOKEN_PROGRAM_ADDRESS });
    if (t.transfer.destination !== String(ata)) return "invalid_exact_svm_payload_recipient_mismatch";
    if (t.transfer.amount !== req.amount) return "invalid_exact_svm_payload_amount_mismatch";
    const id = createHash("sha256").update(payment.payload.transaction).digest("hex");
    if (settled.has(id)) return "duplicate_settlement";
    settled.add(id);
    return { tx: base58Encode(createHash("sha512").update(id).digest()), payerSigs: sig.sigs };
  }

  async function handle(request) {
    const url = new URL(`https://${host}${request.path}`);
    const req = reqs[url.pathname];
    const headers = Object.fromEntries(Object.entries(request.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    seen.push({ path: request.path, headers });
    if (!req) return { status: 404, headers: {}, body: '{"error":"not_found"}' };
    const pr = { x402Version: 2, error: "Payment required", resource: { url: `https://${host}${url.pathname}` }, accepts: [req] };
    const p402 = (error) => ({ status: 402, headers: { "payment-required": b64json({ ...pr, error }) }, body: "{}" });
    const sigHeader = headers["payment-signature"];
    if (!sigHeader) return p402("Payment required");
    let payment;
    try {
      payment = JSON.parse(Buffer.from(sigHeader, "base64").toString("utf8"));
    } catch {
      return p402("Invalid payment");
    }
    if (headers["x-payment-refetch"] !== undefined) {
      const rec = records.get(headers["x-payment-refetch"]);
      const sig = validSignatures(payment.payload.transaction);
      if (!rec || rec.path !== url.pathname || !sig.sigs.includes(rec.payer)) return { status: 402, headers: {}, body: '{"error":"refetch_refused"}' };
      return { status: 200, headers: {}, body: rec.body };
    }
    if (!sameRequirement(payment.accepted, req)) return p402("No matching payment requirements");
    const r = await facilitator(payment, req);
    if (typeof r === "string") return p402(r);
    const body = JSON.stringify({ series: [{ date: "2026-12-14", excl: 100.1 }] });
    records.set(r.tx, { path: url.pathname, payer: r.payerSigs[0], body });
    return { status: 200, headers: { "payment-response": b64json({ success: true, transaction: r.tx, network: req.network }) }, body };
  }

  async function send(target, request) {
    if (target.host !== host) throw new Error(`mock seller only serves ${host}`);
    const r = await handle(request);
    const decode = (v) => (v ? JSON.parse(Buffer.from(v, "base64").toString("utf8")) : undefined);
    const res = { url: `https://${host}${request.path}`, method: request.method ?? "GET", status: r.status, headers: r.headers, body: r.body, bodyBytes: r.body.length, paymentRequired: decode(r.headers["payment-required"]), paymentResponse: decode(r.headers["payment-response"]) };
    res.reason = reasonOf(res);
    return res;
  }

  return { send, seen, settled };
}
