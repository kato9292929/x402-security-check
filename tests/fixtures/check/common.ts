// 例で使う架空のモジュールの型だけ。中身は無い。
export type Verified = { isValid: boolean; payer: string; payload: { authorization?: { from: string } } };
export declare const facilitator: {
  verify(paymentHeader: string, requirements: unknown): Promise<Verified>;
  settle(paymentHeader: string, requirements: unknown): Promise<{ success: boolean; transaction: string; payer: string }>;
};
export declare const market: { buyFor(wallet: string, item: string): Promise<{ order: string }> };
export declare const db: { ordersOf(wallet: string): Promise<unknown[]>; sessionWallet(token: string): Promise<string | null> };
export declare const requirements: unknown;
export declare function paymentRequired(): Response;
export declare function verifyWalletSignature(wallet: string, message: string, signature: string): Promise<boolean>;
