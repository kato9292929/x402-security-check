# 静的点検の例（項目1・項目14）

スキル（`skills/x402-security-check/SKILL.md`）を走らせて判定を確かめるための、小さな seller のコード。
どれも動かすためのものではなく、読まれるためのもの。ネットワークにも出ない。

| ファイル | 項目 | 期待する判定 |
| --- | --- | --- |
| `item14-flagged.ts` | 14 | 指摘される（本文の `wallet` をそのまま操作の対象にする） |
| `item14-ok-payer-match.ts` | 14 | 指摘されない（検証済みの決済の支払者と照合する） |
| `item14-ok-separate-auth.ts` | 14 | 指摘されない（決済とは別に、アカウントの持ち主の署名を求める） |
| `item14-ok-self-only.ts` | 14 | 指摘されない（操作の対象が決済した本人に限られる） |
| `item1-flagged-settle-first.ts` | 1 | 指摘される（自前の middleware が handler より先に settle する） |
| `item1-ok-validate-before-402.ts` | 1 | 指摘されない（402 を返す前に入力を検証する） |

`facilitator`・`db`・`market` は架空のモジュール。どれも実在するサービスの再現ではない。
