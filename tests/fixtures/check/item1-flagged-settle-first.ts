// 項目1：指摘される例。自前の middleware が支払いの種類だけを見て settle し、そのあとで handler に渡す。
// handler の入力チェック（400）は決済の後なので、不正な入力でも代金は戻らない。
import { facilitator, paymentRequired, requirements } from "./common.js";

type Handler = (req: Request) => Promise<Response>;

export function paid(handler: Handler): Handler {
  return async (req) => {
    const header = req.headers.get("PAYMENT-SIGNATURE");
    if (!header) return paymentRequired();
    const s = await facilitator.settle(header, requirements);
    if (!s.success) return paymentRequired();
    return handler(req);
  };
}

export const GET = paid(async (req) => {
  const text = new URL(req.url).searchParams.get("text");
  if (!text || text.length > 1000) return Response.json({ error: "invalid_text" }, { status: 400 });
  return Response.json({ sha256: text.length });
});
