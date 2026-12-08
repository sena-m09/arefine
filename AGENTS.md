# aRefine

コーディングエージェントのセッションログなどから人間の指摘を拾い、改善提案を出すツール。
コア（packages/core）と、付け外しできる観点＝refiner（refiners/）の2層で構成する。

ルールの頭の `[G-001]` は、ルールを番号で指すための ID。
文面を直しても番号は変えず、消したルールの番号は使い回さない。ルールを足したら、いま使っている最大の番号の次を振る。

## 設計上のルール
- [G-001] コアは refiner の中身を知らない。refiner 固有の処理をコアに書かない
- [G-002] observation は refiner に依存しない共通形式。refiner 固有の情報は refiner 側の状態に持つ
- [G-003] エージェント固有の処理（ログ形式の読み取り、hook）は sources/ と plugin/ に閉じ込める
- [G-004] refiner はすべて既定で無効。有効化は設定ファイルで行う
- [G-005] ログや設定など外から読む JSON は、zod のスキーマを通してから使う
- [G-006] 型アサーション（`as`）と non-null アサーション（`!`）は使わない。型注釈・`satisfies`・zod・条件分岐で型を付ける。`as const` だけは使ってよい
- [G-007] どうしても要るときは、`// oxlint-disable-next-line typescript/consistent-type-assertions -- 理由`（`!` なら typescript/no-non-null-assertion）で理由を書いて1行だけ外す
- [G-008] `let` は使わない。try/catch で値を決めるなら関数に切り出して return する。テストは beforeEach で共有変数を書き換えず、テストごとに setup 関数を呼ぶ
- [G-009] 配列の変換は map・filter・flatMap で書き、ファイル書き込みのような副作用を伴う繰り返しだけ for...of を使う。添字の for・for...in・while・forEach は使わない
- [G-010] `let` とループの制限は tools/lint/local.ts のローカルルールで検出する。AI が書きがちで避けたい書き方を見つけたら、AGENTS.md に書くだけでなく lint のルールにできないかを先に考える

## データの扱い
- [G-011] 生のセッションログ、そこから取ったコード片をコミットしない
- [G-012] テストのフィクスチャは、判定に要るフィールドだけを持つレコードを手で書き、packages/core/test/fixtures/ に置く。実際のログを削って使わない。`cwd` などのパスは `/home/user/example` のような架空のものにする

## 進め方
- [G-013] 作業はマイルストーンごとの GitHub issue を起点にする。着手前に issue の「着手時に決めること」を確認し、決まっていなければ先に決める
- [G-014] issue ごとにブランチを切り、PR にする。main へ直接コミットしない
- [G-015] PR を出す前に `bun run lint`・`bun run typecheck`・`bun run test` を通す。CI でも同じものが回る
- [G-016] 実際のログでの確認は、`AREFINE_HOME` を作業用のフォルダに向けて行う。本物の `~/.arefine/` には書かない
- [G-017] 方針を決めたり変えたりしたら、docs/adr/template.md を写して ADR を足し、同じ PR に入れる。ADR には決めたことと経緯の issue・PR の番号だけを書き、背景・比べた案・測定は issue と PR に書く
- [G-019] ADR は書いたあとに直さない。方針を変えるときは新しい ADR を足し、古い ADR の状態欄に置き換え先のファイル名を書く
- [G-020] 決まっていないことは issue にする。決まったら ADR を足して issue を閉じる

## 実行環境
- [G-018] CLI はビルドせず、Node が .ts の型注釈を取り除いてそのまま実行する。enum や namespace など、型を消すだけでは動かない構文は使わない（tsconfig の erasableSyntaxOnly で検出する）
