// 項目14：指摘される例。決済は検証しているが、誰のアカウントを操作するかを本文の wallet で決めている。
// 別の人のウォレットを書いて自分が払えば、その人のアカウントで買い付けが走る。
import { facilitator, market, paymentRequired, requirements } from "./common.js";

export async function POST(req: Request): Promise<Response> {
  const header = req.headers.get("PAYMENT-SIGNATURE");
  if (!header) return paymentRequired();
  const v = await facilitator.verify(header, requirements);
  if (!v.isValid) return paymentRequired();

  const { wallet, item } = (await req.json()) as { wallet: string; item: string };
  const result = await market.buyFor(wallet, item); // wallet は自己申告のまま
  await facilitator.settle(header, requirements);
  return Response.json(result);
}
