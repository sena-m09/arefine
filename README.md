# aRefine

コーディングエージェントのセッションログから、人間が AI に出した修正の指示を拾い、AGENTS.md やリンターの設定をどう直すかの提案を出すツールです。いまは Claude Code のセッションログに対応しています。

設計で決めたことは [docs/adr/](docs/adr/) にあります。

## 必要なもの

- Node 24 以上
- [bun](https://bun.sh/)（依存のインストールに使います）
- Claude Code（`claude` コマンド。提案を作るときに `claude -p` を呼びます）

## インストール

リポジトリを取ってきて、依存を入れます。

```sh
git clone https://github.com/sena-m09/arefine.git
cd arefine
bun install
```

`arefine` コマンドを PATH の通ったフォルダに置きます。CLI はビルドせずに .ts のまま動くので、`packages/core/src/cli.ts` へのシンボリックリンクを作ります。次の例は `~/.local/bin` が PATH に入っている場合です。

```sh
ln -s "$PWD/packages/core/src/cli.ts" ~/.local/bin/arefine
arefine --help
```

チェックアウトを別の場所に動かしたときは、リンクを作り直してください。

## 使い方

`~/.arefine/config.yaml` で観点を有効にします。観点はすべて既定で無効です。

```yaml
refiners:
  prevent:
    enabled: true
```

同梱の観点は `prevent` です。繰り返し出ている修正指示ごとに、同じ訂正を二度させないための手段（ディレクトリ構造・permissions・hook・リンター・テスト・skill・定期実行・指示ファイル）を選んで提案します。以前の名前の `lint` で有効にしていた設定は、`prevent` に書き換えてください。

一部のリポジトリでだけ観点を動かしたいときは、`~/.arefine/<owner>__<repo>/config.yaml` に同じ形で書きます。ここに書いた観点の設定は、そのリポジトリでだけ `~/.arefine/config.yaml` の値を置き換えます。`custom_refiners` に書いた自作の観点は、そのリポジトリでだけ読み込みます。観点が1つも有効でないリポジトリは、発話を LLM に渡さないので費用がかかりません。

作業用のリポジトリの下に別のリポジトリをチェックアウトして作業しているなら、作業用のリポジトリの config.yaml に `include_repos` を書くと、下のリポジトリの指示もまとめて数え、提案を作業用のリポジトリのレポートに出します。`checkout` には作業用のリポジトリのチェックアウトの場所を書きます。観点は、そこにある CLAUDE.md やリンターの設定を読みます。

```yaml
# ~/.arefine/acme__workspace/config.yaml
refiners:
  prevent:
    enabled: true
include_repos:
  - acme/app
  - acme/api
checkout: ~/works/acme-workspace
```

作業用のリポジトリの下に、自分で自由に直せるリポジトリ（skill や hook を配る個人用の plugin など）があるなら、`propose_to` にそのフォルダを書きます。観点は作業用のリポジトリ全体を読み、そのフォルダで実現できる提案をそこに置きます。そこでは実現できない提案だけ、ほかのリポジトリのファイルを挙げます。

```yaml
# ~/.arefine/acme__workspace/config.yaml
checkout: ~/works/acme-workspace
propose_to: ~/works/acme-workspace/repos/personal-plugin
```

どのリポジトリでも通用する好みや進め方の指示を、ユーザー単位の設定（`~/.agents/AGENTS.md`・`~/.claude/CLAUDE.md` など）への提案にしたいときは、`~/.arefine/_user/config.yaml` で観点を有効にします。どのリポジトリで出た指示も合わせて数え、提案を `~/.arefine/_user/reports/<日付>.md` に書きます。ユーザー単位の設定をリポジトリで管理しているなら、`checkout` にそのチェックアウトの場所を書きます。観点はそこにあるファイルを読み、書き換えるファイルもその中から挙げます。

```yaml
# ~/.arefine/_user/config.yaml
refiners:
  prevent:
    enabled: true
    threshold: 2
checkout: ~/works/dotfiles
```

ここで観点を有効にすると、どのリポジトリでの会話か分からない発話も、ユーザー単位の提案のために LLM で判定します。その分の費用がかかります。

`arefine run` を実行すると、セッションログの新しい分を読み、提案を `~/.arefine/<owner>__<repo>/reports/<日付>.md` に書きます。提案にするほどまだ出ていない指示は、同じレポートの「様子を見る指示」に一覧で載ります。

発話は1件ずつ LLM で判定するので、初めて実行するときは、たまっているセッションログの分だけ時間と費用がかかります。1回の実行で使う金額の上限は既定で1ドルで、発話 220〜330 件ほどを 15〜22 分で処理します。上限に達したら残りは次の実行に回り、続きから処理します。レポートが出るのは、そのリポジトリの発話を処理し終えた実行からです。早く出したいときは、`arefine run` を繰り返すか、config.yaml で上限を一時的に上げてください。`--repo owner/name` を付けると、そのリポジトリだけを先に処理できます。

```yaml
budget_usd: 5  # 1回の実行で LLM に使う金額の上限（ドル）
```

定期実行にするときは `arefine schedule` を実行し、表示された `launchctl bootstrap` のコマンドで登録してください。既定では毎日 3:00 に動きます。頻度と時刻は config.yaml で変えられます。

```yaml
schedule: weekly        # daily（毎日）か weekly（毎週月曜）
schedule_time: "08:30"  # そのマシンの時刻で 0:00〜23:59
```

頻度や時刻を変えたら、`arefine schedule` をもう一度実行し、表示された `launchctl bootout` と `launchctl bootstrap` で登録し直してください。

定期実行が失敗したときは、macOS の通知に「定期実行が失敗しました。ログ: …」と出ます。理由はそのログで確かめてください。

## 提案を PR と issue として出す

リポジトリの config.yaml に `publish` を書くと、`arefine run` はレポートを書いたあと、そのリポジトリへの提案を PR か issue として出します。`account` には、PR と issue を出す GitHub アカウントを書きます。gh でそのアカウントにログインしておいてください。gh でいま有効になっているアカウントでなくてもかまいません。PR を出すには、そのアカウントにリポジトリへの push の権限が要ります。

```yaml
# ~/.arefine/acme__widget/config.yaml
publish:
  account: alice
```

ユーザー単位の設定への提案は、`_user/config.yaml` の `checkout` に書いたリポジトリに出します。そのリポジトリの config.yaml にも `publish` を書いてください。

提案は PR にします。取り入れるかどうかは PR を見て決めてください。settings・hook・CI を書き換える提案や、承認を省く方向の提案も PR にします。取り返しのつかない操作にかかわる提案は、Draft の PR にします。

入れ方の候補が 2 つある提案は、入れ方ごとに PR を 1 つずつ出します。2 つを見比べて片方をマージし、もう片方はマージせずに閉じてください。候補が 3 つ以上ある提案は、すべての入れ方を並べた issue にします。

PR の書き換えは、aRefine が `~/.arefine/<owner>__<name>/clone/` に持つ専用の clone で行うので、手元のチェックアウトには触りません。どう書き換えるかは claude が考え、ファイルへの書き込みは aRefine が行います。次のときは、PR にせず issue として出します。

- claude の書き換えが、提案に挙げていないファイルに及んだとき
- 書き換えをうまく当てられなかったとき
- 既定のブランチのファイルが提案と食い違っていて書き換えられない、と claude が答えたとき。手元でまだ push していない変更をもとにした提案は、こうなることがあります

PR と issue にはラベル `arefine` が付きます。取り入れないときは、PR ならマージせずに閉じ、issue なら「Close as not planned」で閉じてください。そう閉じた提案の指示は、あとで件数が増えても提案し直しません。入れ方ごとに出した 2 つの PR は、2 つともマージせずに閉じたときだけ、取り入れなかったものとして扱います。同じ指示から、ほかの PR や issue を出すことはありません。

次の提案は出さず、レポートにだけ残します。

- 本文に、手元のパス、ほかのリポジトリの名前、発話そのもののどれかが入っている提案。ほかのリポジトリの名前が入っていても出したいリポジトリでは、`publish` に `allow_repo_names: true` を書いてください。作業用のリポジトリの下にある個人用のリポジトリのように、まとめたリポジトリの話をするのが当たり前の出し先で使います
- 作業フォルダの外のファイルや、2 つ以上のリポジトリのファイルを書き換える提案
- PR にしようとして書き換えても、差分が出なかった提案
- PR にしようとしたら、もう取り入れてあると claude が答えた提案

aRefine が出して開いたままの issue と PR が 10 件あるリポジトリには、新しく出しません。閉じられて 10 件を切ると、次の実行から出します。PR の書き換えにも LLM を使うので、その回の `budget_usd` を使い切っていたら、次の実行で出します。

何をどこに出すかは、`arefine publish --dry-run` で確かめられます。定期実行を待たずに出したいときは、`arefine publish` を実行してください。

## 提案をセッションの開始時に知らせる

Claude Code のプラグインを入れると、まだ読んでいない提案があるリポジトリでセッションを始めたときに、件数とレポートのパスを知らせます。Claude Code の中で次を実行してください。

```
/plugin marketplace add sena-m09/arefine
/plugin install arefine@arefine
```

プラグインは、Claude Code から見える PATH の `node` で動きます。その `node` も Node 24 以上にしてください。古いと、セッションを始めるたびに hook のエラーが出ます。

提案を読み終えたら、そのリポジトリのフォルダで `arefine ack` を実行してください。そのリポジトリの提案をすべて読んだことにして、次からは知らせなくなります。別のフォルダから実行するときは、`arefine ack --repo owner/name` でリポジトリを指定します。ユーザー単位の設定への提案は、どのフォルダでセッションを始めても知らせます。読み終えたら `arefine ack --user` を実行してください。

「様子を見る指示」は提案の件数に入らないので、それだけのレポートでは知らせません。`arefine ack` を実行するまでは、そのリポジトリでセッションを始めるたびに知らせます。`/clear` や compact のあとには知らせません。
