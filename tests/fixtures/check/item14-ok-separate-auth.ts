// 項目14：指摘されない例。決済とは別に、アカウントの持ち主の署名（または発行済みのセッション）を求める。
import { db, facilitator, market, paymentRequired, requirements, verifyWalletSignature } from "./common.js";

export async function POST(req: Request): Promise<Response> {
  const { wallet, item, signature } = (await req.json()) as { wallet: string; item: string; signature?: string };
  const session = req.headers.get("authorization")?.replace(/^Bearer /, "");
  const owner = session ? await db.sessionWallet(session) : null;
  const signed = signature ? await verifyWalletSignature(wallet, `buy ${item}`, signature) : false;
  if (owner !== wallet && !signed) return Response.json({ error: "not_the_account_owner" }, { status: 401 });

  const header = req.headers.get("PAYMENT-SIGNATURE");
  if (!header) return paymentRequired();
  const v = await facilitator.verify(header, requirements);
  if (!v.isValid) return paymentRequired();
  const result = await market.buyFor(wallet, item);
  await facilitator.settle(header, requirements);
  return Response.json(result);
}
