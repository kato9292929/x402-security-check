/** The test wallet's USDC balance (atomic units), read from the RPC listed for the target. */
export async function usdcBalance(rpc, network, owner, mint) {
  const r = await rpc(network, "getTokenAccountsByOwner", [owner, { mint }, { encoding: "jsonParsed", commitment: "confirmed" }]);
  let total = 0n;
  for (const a of r?.value ?? []) total += BigInt(a?.account?.data?.parsed?.info?.tokenAmount?.amount ?? 0);
  return total;
}
