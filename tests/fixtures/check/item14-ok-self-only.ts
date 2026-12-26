// 項目14：指摘されない例。返すのは決済した本人の注文だけ。リクエストで別のアカウントを指定する入力が無い。
import { db, facilitator, paymentRequired, requirements } from "./common.js";

export async function GET(req: Request): Promise<Response> {
  const header = req.headers.get("PAYMENT-SIGNATURE");
  if (!header) return paymentRequired();
  const v = await facilitator.verify(header, requirements);
  if (!v.isValid) return paymentRequired();
  const orders = await db.ordersOf(v.payer); // verify を通った決済の支払者
  await facilitator.settle(header, requirements);
  return Response.json({ orders });
}
