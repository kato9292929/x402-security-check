/**
 * Delivery Receipt 0.2.0 refetch proof (kato9292929/delivery-receipt docs/spec.md 5.4):
 *   X-Payment-Refetch-Proof: base64url(JSON {"ts": <unix seconds>, "sig": <signature>})
 *   signed message (UTF-8): "x402-refetch-v1\n<payment_id>\n<resource>\n<ts>"
 *   Solana: ed25519 signature of the message by the paying wallet, base58.
 */
import { getBase58Decoder, signBytes } from "@solana/kit";

export const REFETCH_HEADER = "X-Payment-Refetch";
export const REFETCH_PROOF_HEADER = "X-Payment-Refetch-Proof";
export const REFETCH_PROOF_VERSION = "x402-refetch-v1";

export const proofMessage = ({ paymentId, resource, ts }) =>
  new TextEncoder().encode(`${REFETCH_PROOF_VERSION}\n${paymentId}\n${resource}\n${ts}`);

export const encodeProof = ({ ts, sig }) => Buffer.from(JSON.stringify({ ts, sig })).toString("base64url");

/** The proof header value, signed by `signer` (a @solana/kit KeyPairSigner). */
export async function solanaProof(signer, { paymentId, resource, now = Date.now() }) {
  const ts = Math.floor(now / 1000);
  const sig = await signBytes(signer.keyPair.privateKey, proofMessage({ paymentId, resource, ts }));
  return encodeProof({ ts, sig: getBase58Decoder().decode(sig) });
}
