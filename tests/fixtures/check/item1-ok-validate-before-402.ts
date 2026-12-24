// 項目1：指摘されない例。入力の検証を 402 を返す前（＝ verify・settle より前）に行う。
import { facilitator, paymentRequired, requirements } from "./common.js";

export async function GET(req: Request): Promise<Response> {
  const text = new URL(req.url).searchParams.get("text");
  if (!text || text.length > 1000) return Response.json({ error: "invalid_text" }, { status: 400 });

  const header = req.headers.get("PAYMENT-SIGNATURE");
  if (!header) return paymentRequired();
  const v = await facilitator.verify(header, requirements);
  if (!v.isValid) return paymentRequired();
  const body = { sha256: text.length };
  const s = await facilitator.settle(header, requirements);
  if (!s.success) return paymentRequired();
  return Response.json(body);
}
