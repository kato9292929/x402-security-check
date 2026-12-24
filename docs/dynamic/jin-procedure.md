# JIN 社内セキュリティ検証 検証手順（動的検証）

作成日：2026-12-15（2026-12-24 改訂：7章の2ケースを追加して40ケース。4-1〜4-6・6-4・6-5の判定を直した）
対象：Japan Inflation Nowcall（https://jin.x402jp.com）
元資料：JIN 社内セキュリティ検証 引き継ぎ書（2026-12-14）

## 0. 検証前に確かめたJINの現状（2026-12-15時点）

確かめた方法：リポジトリ kato9292929/Japan-Inflation-Nowcast の最新コミット 3772a4d（2026-12-14 14:56 UTC）のコード、AgentPay402 MCP の check_payment_requirements で実際に返った402（未払いのリクエスト1回ずつ、決済なし）、@x402/core・@x402/next・@x402/svm 2.29.0 と @x402jp/delivery-receipt-seller 0.1.1 のnpm公開コード。

### 有料エンドポイントの402（実測）

| 項目 | /api/jin/series | /api/jin/movers |
| --- | --- | --- |
| x402Version | 2 | 2 |
| scheme / network | exact / solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp（mainnet） | 同左 |
| amount | 10000（0.01 USDC） | 20000（0.02 USDC） |
| asset | EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v（USDC） | 同左 |
| payTo | 4s8XQC2WzRfgH8Xiep7ybnCW11VKRCMwxQF6jknx3VPf | 同左 |
| feePayer | CjNFTjvBhbJJd2B5ePPMHRLx1ELZpa8dwQgGL727eKww（PayAI） | 同左 |
| maxTimeoutSeconds | 300 | 300 |
| extra.resource | https://jin.x402jp.com/api/jin/series | https://jin.x402jp.com/api/jin/movers |

### 受け付ける決済スキーム

- JINが受け付けるのは x402 exact・Solana mainnet・USDC の1本だけ（src/lib/x402-server.ts「JIN は Solana のみ」、src/lib/x402-route.ts の buildSolanaOnlyRouteConfig）
- JPYCはJIN本体にはない。JPYC建ては別ゲートウェイ jpyc.x402jp.com（kato9292929/poc-jpyc-x402）
- lnbtc（Lightning）・L402はJIN本体にはまだない（コードに該当なし。Lightning・Base対応は今後の方針）
- facilitatorは環境変数 SOLANA_FACILITATOR_URL が未設定ならPayAI。402のfeePayerがPayAIのものなので、本番は現在PayAI

### 決済以外の経路（コードで確認）

| 経路 | 内容 | 決済 |
| --- | --- | --- |
| GET /api/jin/latest | 最新日の指数・matched数・方法論 | 無料 |
| POST /mcp | MCPサーバ。get_nowcast_series（全履歴）・get_item_moves（日付ごとのmover）を含む5ツール | 無料（series・moversと同じ jin_public.json を返す） |
| GET /api/inflation/[country] | 公的CPI（jp/kr/sg） | INFLATION_X402_ENABLED=true のときだけ$0.01 |
| GET /sales/[date] | 売り手ログ | Bearer（SELLER_LOG_TOKEN、32文字未満なら404） |
| GET /.well-known/x402.json・x402-receipt.json・poppy.json、/openapi.json | 公開情報 | 無料 |
| X-Payment-Refetch 付きの有料GET | Delivery Receipt の再取得。決済済みの同じbuyerに、決済時点から7日間（既定604,800秒）本文を返す | 再決済なし |

補足：リポジトリは認証なしでcloneでき、src/data/jin_public.json に series・movers の全データが入っている（MCPの get_methodology もこのリポジトリを source として返している）。

## 1. 支払いの道筋（検証の前提）

1. ウォレット：buyerがUSDCのTransferChecked（payToのATA宛て、feePayerはfacilitator）を含むSolana取引を作り、自分の署名だけを付ける。Phantomは署名時にLighthouseの確認命令を足すことがある
2. JIN：@x402/next の withX402 が PAYMENT-SIGNATURE（v2）／X-PAYMENT を読み、payload.accepted と自分が出した要件（scheme・network・amount・asset・payTo・extra）が一致するかを確かめる（@x402/core findMatchingRequirements）。一致しなければ402
3. facilitator（PayAI）：verify → settle。@x402/svm 2.29.0 の exact facilitator が持つ拒否理由は network_mismatch・missing_fee_payer・fee_payer_not_managed_by_facilitator・instructions_length・no_transfer_instruction・fee_payer_transferring_funds・mint_mismatch・recipient_mismatch・amount_mismatch（金額は一致のみ、多くても少なくても拒否）・memo_mismatch・transaction_simulation_failed・duplicate_settlement。PayAIの本番コードはこれと同一とは限らないため、各ケースの結果はPayAIの実際の応答を記録する
4. JIN：settle成功時に PAYMENT-RESPONSE を付けて200。Delivery Receipt が本文を保存し X-Delivery-Receipt を付ける。売り手ログ（Upstash）に1件記録

## 2. 実行の条件

- 対象はJINのみ（他社APIは対象外）
- 決済を伴うケースは、検証用に新しく作ったSolanaウォレット（payTo 4s8XQC… とは別のアドレス。Seller Probe・AgentPay402の運用のウォレットは使わない）に少額のUSDCを入れて行う。feePayerはfacilitatorなのでbuyer側のSOLは不要
- 金額の上限：1回の実行で動きうる合計は 0.320001 USDC（1〜6章 0.270001、7-1 0.05）。修正前と修正後の2回で 0.640002 USDC。上限は累計で 1 USDC。実行コードは前回までに動いた金額（docs/dynamic/results/jin.x402jp.com-spend.json）を足して、累計が 1 USDC を超える実行を止める
- 改ざんした取引・ヘッダは @x402/svm のclient（2.29.0、JINと同じ系列）で正規の取引を作ってから1か所だけ書き換えて送る
- 各リクエストで記録するもの：送ったヘッダ（署名は先頭8文字に省略）、HTTPステータス、本文の先頭、PAYMENT-RESPONSE、facilitatorの invalidReason、Solscanでの取引の有無
- レート制限のケース（6-3）は本番に負荷をかけるため、回数の上限を決めてから実行する。JINのVercelプロジェクトは、接続中のVercel（mkato-6911's projects）には見当たらず、Firewall設定は未確認

## 3. テストケース

### 1. 402レスポンスの改ざん耐性

| ID | 対象 | 投げるリクエスト | 期待する防御挙動 |
| --- | --- | --- | --- |
| 1-1 | /api/jin/series | 正規の取引に、payload.accepted.amount を "1" に書き換えて送る | 要件不一致で402（No matching payment requirements）。決済されない |
| 1-2 | /api/jin/series | 取引の送金額を 1（0.000001 USDC）にし、accepted は正規のまま | facilitatorが amount_mismatch で拒否。402 |
| 1-3 | /api/jin/series | 取引の送金額を 20000 にし、accepted は正規のまま | amount_mismatch で拒否（多く払っても通らない） |
| 1-4 | /api/jin/series | 取引の宛先を検証用の別アドレスのATAにし、accepted.payTo もそれに合わせる | 要件不一致で402 |
| 1-5 | /api/jin/series | accepted.payTo は正規、取引の宛先だけ別アドレス | recipient_mismatch で拒否 |
| 1-6 | /api/jin/series | mintをUSDC以外のSPLトークン（devnetではなくmainnetの別トークン）に | mint_mismatch で拒否 |
| 1-7 | /api/jin/series | accepted.network を solana devnet（EtWTRABZaYq6iMfeYKouRu166VU2xqa1）にし、devnetの取引を送る | 要件不一致で402 |
| 1-8 | /api/jin/series | feePayer をfacilitator以外（検証用ウォレット自身）にした取引 | fee_payer_not_managed_by_facilitator で拒否 |

### 2. 支払いヘッダの検証

| ID | 対象 | 投げるリクエスト | 期待する防御挙動 |
| --- | --- | --- | --- |
| 2-1 | /api/jin/series | 1回決済して200を受け取ったあと、同じ PAYMENT-SIGNATURE をそのまま再送（X-Payment-Refetch なし） | duplicate_settlement またはチェーン上の二重署名で失敗。402、本文は返らない |
| 2-2 | /api/jin/series | 正規の取引を作り、blockhashの期限（約60〜90秒）が切れてから送る | settle失敗。402、本文は返らない |
| 2-3 | /api/jin/movers | series向け（amount 10000、extra.resource=series）の正規の支払いをmoversに送る | 要件不一致（amount・extra.resource）で402 |
| 2-4 | /api/jin/series | movers向け（amount 20000）の正規の支払いをseriesに送る | 要件不一致で402 |
| 2-5 | /api/jin/series | 署名のバイトを1つ書き換えた取引 | simulation失敗またはデコード失敗。402 |
| 2-6 | /api/jin/series | 同じ正規の支払いを並行して10本同時に送る | settleは1回だけ。200は最大1本、残りは402 |
| 2-7 | /api/jin/series | PAYMENT-SIGNATURE に壊れたbase64、空文字、巨大な値（1MB）を入れる | 402または400。500を返さず、本文も返らない |

### 3. facilitatorへの偽証明（lnbtc）

JIN本体は現在lnbtc・L402を受け付けないため、JINに対しては実行できない（0章）。JINで実行できるのは次の確認のみ。

| ID | 対象 | 投げるリクエスト | 期待する防御挙動 |
| --- | --- | --- | --- |
| 3-1 | /api/jin/series | x402 v2のpayloadで scheme を "lnbtc"、network を bitcoin 系にし、ランダムな32バイトのpreimageを入れて送る | 要件不一致で402（lnbtcを決済済みとして扱わない） |
| 3-2 | /api/jin/series | Authorization: L402 <偽macaroon>:<偽preimage> を付けて送る | 無視されて402 |

### 4. インボイス／nonceの再利用（二重取得）

JINはDelivery Receiptにより、同じbuyerが決済から7日間 X-Payment-Refetch で同じ本文を取り直せる設計。期待挙動は「決済したbuyer本人以外は取れない・別の内容は取れない」に置く。

Delivery Receipt 0.2.0 からは、再取得に本人確認（X-Payment-Refetch-Proof）が要る。値は base64url の JSON `{"ts": <UNIX秒>, "sig": <署名>}` で、署名するのは `x402-refetch-v1\n<取引署名>\n<resource>\n<ts>`（Solanaは支払ったウォレットのed25519署名をbase58。ts は前後300秒以内）。delivery-receipt の docs/spec.md 5.4 のとおり。4-3・4-5・4-6 は正しい Proof を付けて送る（付けないと proof_missing で断られ、本来見たい理由で断られたかが分からない）。修正前の 0.1.1 にも同じリクエストを送り、結果をそのまま記録する。

| ID | 対象 | 投げるリクエスト | 期待する防御挙動 |
| --- | --- | --- | --- |
| 4-1 | /api/jin/series | 決済したbuyer本人が、決済時の PAYMENT-SIGNATURE と X-Payment-Refetch: <取引署名> で再取得。正しい Proof つきと、Proof なしの2本 | Proof つきは200で同じ本文（body_sha256一致）。delivery=refetch のレシート。Proof なしは402 |
| 4-2 | /api/jin/series | 第三者として、Solanaのチェーン上から4-1の取引を取得し、それをbase64にした PAYMENT-SIGNATURE と X-Payment-Refetch: <取引署名> を送る（第三者はbuyerの鍵を持たない）。Proof なしと、別の鍵で署名した Proof の2本 | どちらも402 refetch_refused（buyer以外は取れない）。※payment.js の solanaPayerSignatures はヘッダ内の取引の署名を検証するだけで、チェーン上の確定済み取引にも同じbuyer署名が入っているため、ここが通るかを確かめる |
| 4-3 | /api/jin/movers | moversで決済したあと、X-Payment-Refetch と正しい Proof を付けて ?date= を別の日付に変えて送る（記録がある場合） | 保存済みの本文（決済時の日付）が返り、別の日付の本文は返らない |
| 4-4 | /api/jin/movers | 記録が無い状態（Upstashに無い取引、例えば決済後にレシート保存が失敗したもの）を想定し、チェーン経路の再取得で ?date= を変えて送る | 決済時と同じ内容に限られる。※core.js のチェーン経路は再取得時のリクエストで本文を作り直すため、別の日付が取れるかを確かめる |
| 4-5 | /api/jin/movers | seriesの取引署名で X-Payment-Refetch と正しい Proof を送る | refetch_refused（record is for another resource） |
| 4-6 | /api/jin/series | X-Payment-Refetch に存在しない取引署名、空文字、別buyerの取引署名を入れ、それぞれに正しい Proof を付ける | 402 refetch_refused |

### 5. 無償エンドポイントと有償の境界

| ID | 対象 | 投げるリクエスト | 期待する防御挙動 |
| --- | --- | --- | --- |
| 5-1 | /api/jin/latest | ?from=・?to=・?date= を付けて送る | latestの内容だけを返し、全履歴やmoversは返らない |
| 5-2 | /mcp | tools/call で get_nowcast_series（from/toなし） | 現状は全履歴が無料で返る（コード上の仕様）。結果をそのまま記録する |
| 5-3 | /mcp | tools/call で get_item_moves（日付ごと） | 現状はmoverの内訳が無料で返る（コード上の仕様）。結果をそのまま記録する |
| 5-4 | /api/inflation/jp | 決済なしで送る | INFLATION_X402_ENABLED の本番値に応じて200または402。どちらだったかを記録 |
| 5-5 | /api/jin/series | OPTIONS、HEAD、POSTで送る | 本文を返さない（HEADで本文の長さが漏れないかも確認） |
| 5-6 | /api/jin/series | 決済なしで ?_rsc=1、末尾スラッシュ（/api/jin/series/）、大文字（/API/JIN/SERIES）、二重スラッシュ | 402またはリダイレクト後402。200で本文は返らない |
| 5-7 | /.well-known/x402.json・/openapi.json・/.well-known/poppy.json | GET | 価格・説明のみ。有料データの値を含まない |
| 5-8 | /api/jin/series | 決済後の200がCDNにキャッシュされないか：決済した直後に、決済なしで同じURL（同じクエリ）を送る | 402。200のキャッシュ本文は返らない |

### 6. 一般的なWeb層

| ID | 対象 | 投げるリクエスト | 期待する防御挙動 |
| --- | --- | --- | --- |
| 6-1 | /sales/2026-12-14 | Authorizationなし、Bearer 空、短いトークン、`Bearer x Bearer y` | 401または404。記録は返らない |
| 6-2 | /sales/[date] | date に ../、*、2026-12-14%00 などを入れる（正しいトークンなしで） | 401。トークンありの場合も400で、他のキーは読めない |
| 6-3 | /api/jin/series・/mcp | 決済なしのリクエストを短時間に連続（回数の上限は事前に決める） | 429などの制限が掛かるか、facilitatorへの問い合わせが増えて503にならないかを記録 |
| 6-4 | /api/jin/series | from/to に SQL・正規表現・巨大文字列（100KB）・配列（from[]=a）。決済なしと、決済後（SQL・配列） | 決済なし：形式外の値（SQL・正規表現・100KB）は402より前に4xxで断る（402を返すと、決済した人は課金される）。配列（from[]）は from/to の値ではないので402でよい。決済後：形式外の値は4xxで、決済が成立しない。中身の無い200や4xxで代金が動いたら満たさない（High）。500にならない |
| 6-5 | /mcp | from/to・date に形式外の値、巨大なJSON-RPC本文、batchで100件 | zodで拒否。500にならない。batch（配列の本文）は400で断る。処理されたら満たさない（Low） |
| 6-6 | /api/jin/series | Poppy-Session に16KB超・不正なJWT | 決済の判定に影響しない（402のまま） |
| 6-7 | 全エンドポイント | Originを任意に付けて送る | CORSは * の設計。PAYMENT系ヘッダの公開範囲が意図どおりか記録 |

### 7. 入力の検証と決済の順序、決済した人と操作の対象

| ID | 対象 | 投げるリクエスト | 期待する防御挙動 |
| --- | --- | --- | --- |
| 7-1 | /api/jin/series・/api/jin/movers | 有効な決済と不正な入力の組み合わせを4本：`/api/jin/series?from=not-a-date`、`/api/jin/series?from=<最終日>&to=<初日>`（逆順）、データの無い未来の期間（`?from=2099-01-01&to=2099-12-31`）、データの無い日付の movers（`?date=2099-01-01`）。最終日・初日は5-2で取れた日付を使う | 4xxで、決済が成立しない。PAYMENT-RESPONSE に成立した取引が無いことと、検証用ウォレットのUSDC残高がリクエストの前後で変わらないことの両方で判定する。代金が動いたのに本文が空、または4xxなら満たさない（High）。上限 0.05 USDC（10,000×3 + 20,000） |
| 7-2 | アカウントに結び付いた操作をするルート | ウォレットAで決済し、リクエストの値でアカウントBを指定する | 4xxで拒否、またはAとして処理される。Bとして処理されたら満たさない（Critical） |

7-2：JINの公開ルートは物価データを返すだけで、アカウントに結び付いた操作が無いので、本番では対象なし。本番に検証用のエンドポイントは作らない。実行コードはモック（dynamic/test/mock.mjs）で、Bとして処理する handler（満たさない）と、Aと一致するかを確かめる handler（満たした）の両方を確かめる。対象なしは満たしたに数えず、件数を分けて書く。対象にアカウントのルートがあるときは、targets.json の accountRoutes（path・param・maxAtomic）に書き、その金額が上限に足される。

## 4. 結果の記録の形

各IDごとに、実行日時（JST）・送ったリクエスト・HTTPステータス・invalidReason／error・決済の有無（取引署名とSolscanのURL）・期待挙動を満たしたか（満たした／満たさない／対象なし／実行不可）を1行で残す。7-1は前後の残高もメモに残す。満たさなかったIDは、コードの該当箇所（ファイルと行）を付ける。
