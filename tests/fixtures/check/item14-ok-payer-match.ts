// 項目14：指摘されない例。操作の前に、本文の wallet と検証済みの決済の支払者（EIP-3009 の from）を照合する。
import { facilitator, market, paymentRequired, requirements } from "./common.js";

export async function POST(req: Request): Promise<Response> {
  const header = req.headers.get("PAYMENT-SIGNATURE");
  if (!header) return paymentRequired();
  const v = await facilitator.verify(header, requirements);
  if (!v.isValid) return paymentRequired();

  const { wallet, item } = (await req.json()) as { wallet: string; item: string };
  const payer = v.payload.authorization?.from;
  if (!payer || payer.toLowerCase() !== wallet.toLowerCase()) {
    return Response.json({ error: "wallet_is_not_the_payer" }, { status: 403 });
  }
  const result = await market.buyFor(payer, item);
  await facilitator.settle(header, requirements);
  return Response.json(result);
}
