/**
 * The test wallet for paid cases. The secret key is read from the environment only and is never
 * printed or written; secretForms() returns the strings the result writer must scrub.
 */
export const WALLET_ENV = "X402_DYNAMIC_SOLANA_SECRET_KEY";

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
export function base58Decode(s) {
  let n = 0n;
  for (const ch of s) {
    const i = B58.indexOf(ch);
    if (i < 0) throw new Error("not base58");
    n = n * 58n + BigInt(i);
  }
  const bytes = [];
  while (n > 0n) {
    bytes.unshift(Number(n & 0xffn));
    n >>= 8n;
  }
  for (const ch of s) {
    if (ch !== "1") break;
    bytes.unshift(0);
  }
  return Uint8Array.from(bytes);
}

/** 64 secret-key bytes from a base58 string or a JSON byte array (Solana CLI keypair file content). */
export function parseSecretKey(raw) {
  const s = String(raw ?? "").trim();
  if (!s) throw new Error(`${WALLET_ENV} is not set`);
  let bytes;
  if (s.startsWith("[")) bytes = Uint8Array.from(JSON.parse(s));
  else bytes = base58Decode(s);
  if (bytes.length !== 64) throw new Error(`${WALLET_ENV} must be a 64-byte Solana secret key (base58 or JSON array)`);
  return bytes;
}

export function secretForms(env = process.env) {
  const raw = env[WALLET_ENV];
  return raw ? [String(raw).trim()] : [];
}

/** { signer, address } from the environment. */
export async function loadWallet(env = process.env) {
  const bytes = parseSecretKey(env[WALLET_ENV]);
  const { createKeyPairSignerFromBytes } = await import("@solana/kit");
  const signer = await createKeyPairSignerFromBytes(bytes);
  return { signer, address: String(signer.address) };
}

export function base58Encode(bytes) {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let s = "";
  while (n > 0n) {
    s = B58[Number(n % 58n)] + s;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    s = "1" + s;
  }
  return s;
}
