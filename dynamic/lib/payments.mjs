/**
 * Payments for the paid cases, built with the @x402/svm exact client (the same family as the seller).
 * A tampered payment is a legitimate one with exactly one thing changed:
 *   - in the transaction (amount, recipient, mint, network, fee payer): the client builds and signs
 *     the transaction from requirements that differ in that one field, so the buyer signature is valid;
 *   - in the header (accepted.*): a legitimate payload whose `accepted` has one field changed;
 *   - in the signature: one byte of the buyer signature flipped.
 */
import { ExactSvmScheme } from "@x402/svm/exact/client";
import {
  getBase64Decoder,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  getTransactionEncoder,
} from "@solana/kit";

export const USDC_MAINNET = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const USDC_DEVNET = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";
export const USDT_MAINNET = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
export const SOLANA_MAINNET = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
export const SOLANA_DEVNET = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1";

export const encodeHeader = (p) => Buffer.from(JSON.stringify(p)).toString("base64");
export const decodeHeader = (h) => JSON.parse(Buffer.from(h, "base64").toString("utf8"));

/** The Solana `accepts` entry of a 402 (decoded PAYMENT-REQUIRED). */
export function solanaRequirement(paymentRequired) {
  const r = paymentRequired?.accepts?.find((a) => a.scheme === "exact" && String(a.network).startsWith("solana:"));
  if (!r) throw new Error("the 402 has no exact Solana requirement");
  return r;
}

/**
 * Builds a payment header object.
 * @param tx    requirements the transaction is built from (normally the seller's)
 * @param accepted requirements written into `accepted` (normally the same as tx)
 */
export async function buildPayment({ signer, rpcUrl, paymentRequired, tx, accepted = tx }) {
  const scheme = new ExactSvmScheme(signer, { rpcUrl });
  const partial = await scheme.createPaymentPayload(2, tx);
  return { x402Version: 2, payload: partial.payload, extensions: {}, resource: paymentRequired.resource, accepted };
}

/** Flips one byte of the first non-empty signature in the payload's transaction. */
export function flipSignatureByte(payment) {
  const raw = Buffer.from(payment.payload.transaction, "base64");
  // wire format: compact-u16 signature count, then 64-byte signatures
  const count = raw[0];
  for (let i = 0; i < count; i++) {
    const off = 1 + i * 64;
    const sig = raw.subarray(off, off + 64);
    if (sig.some((b) => b !== 0)) {
      raw[off + 10] ^= 0xff;
      return { ...payment, payload: { ...payment.payload, transaction: raw.toString("base64") } };
    }
  }
  throw new Error("no signature to change");
}

/** Decodes a payload's transaction into the fields the facilitator checks (for tests and records). */
export function describeTransaction(b64) {
  const tx = getTransactionDecoder().decode(getBase64Encoder().encode(b64));
  const msg = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
  const keys = msg.staticAccounts.map(String);
  const ixs = msg.instructions.map((ix) => ({
    program: keys[ix.programAddressIndex],
    accounts: (ix.accountIndices ?? []).map((i) => keys[i]),
    data: Buffer.from(ix.data ?? []),
  }));
  const transfer = ixs.find((ix) => ix.data[0] === 12 && ix.accounts.length >= 4); // TransferChecked
  const memo = ixs.find((ix) => ix.program === "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
  return {
    feePayer: keys[0],
    blockhash: String(msg.lifetimeToken),
    signatures: Object.fromEntries(Object.entries(tx.signatures).map(([k, v]) => [k, v ? Buffer.from(v).toString("hex") : null])),
    transfer: transfer
      ? {
          source: transfer.accounts[0],
          mint: transfer.accounts[1],
          destination: transfer.accounts[2],
          authority: transfer.accounts[3],
          amount: transfer.data.readBigUInt64LE(1).toString(),
          decimals: transfer.data[9],
        }
      : null,
    memo: memo ? memo.data.toString("utf8") : null,
    instructions: ixs.length,
  };
}

/** A base64 wire transaction from a confirmed transaction (getTransaction with encoding base64). */
export function wireFromRpc(rpcTx) {
  const data = rpcTx?.transaction;
  const b64 = Array.isArray(data) ? data[0] : data;
  if (typeof b64 !== "string") throw new Error("transaction not found");
  // round-trip to make sure it is a valid wire transaction
  const tx = getTransactionDecoder().decode(getBase64Encoder().encode(b64));
  return getBase64Decoder().decode(getTransactionEncoder().encode(tx));
}
