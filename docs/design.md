# aRefine 設計

## 概要と名前の整理

aRefine は、コーディングエージェントのセッションログなどから「人間の指摘」を拾い、改善提案を出す基盤。旧称 Usoku のリポジトリを aRefine に改め、lint 化プラグイン（旧仮称 lint-garden）は aRefine の最初の「観点」として実装する。

- 入力：Claude Code・Codex のセッションログ、PR レビューコメント
- 構成：ログから改善点を出す「コア」と、どの観点で改善するかを付け外しできる「観点」の2層
- 観点：既定のものを用意しつつ、すべて既定では無効。ユーザー・プロジェクトごとに選んで有効化する
- 出力：まず Markdown のレポート、次の段階で Issue / PR
- 進め方：ユーザー単位のローカル環境で始め、のちにプロジェクトへ導入する

| 旧 | 新 | 備考 |
| --- | --- | --- |
| Usoku（プラグイン管理リポジトリ） | aRefine | リポジトリ名・プロジェクト名 |
| lint-garden（仮称） | lint 化の観点 | 最初に作った観点。名前は `lint` で、#37 で再発防止の観点 `prevent` に広げた |
| `lg` コマンド（仮） | `arefine` コマンド | 案 |

lint 化の観点の詳しい経緯と既存ツール調査は、別ドキュメント「lint-garden（仮称）設計まとめ」にある。

## 全体構成

コアは入力の収集と観点への配送だけを担い、何をどう直すかは観点が決める。観点を差し替えてもコアは変わらない。

```
入力    Claude Code / Codex のセッションログ、PR レビューコメント
  ↓
コア    collect → normalize → dispatch → report
  ↓
観点    再発防止（最初の観点）、スキル改善、コンテキストの入れ方 …
  ↓
出力    Markdown のレポート → のちに Issue / PR
```

最初に作るのは、Claude Code のセッションログを入力に、lint 化の観点で Markdown レポートを出す一本の経路。

## コアの仕様

コアが担うのは、入力を集めて観測に正規化し、有効な観点に渡して、結果をレポートにまとめるところまで。改善の中身（何をどう直すか）は持たない。

### 処理の流れ

1. collect：入力ソースから前回以降の新しい発話を取り出す（どこまで取り出したかを記録）。normalize の1段目もここで行う
2. normalize：人間の修正指示・レビュー指摘を取り出し、observation に正規化する
3. dispatch：有効な観点ごとに、新しい observation を指示のまとまりに振り分けてから観点を実行する（`claude -p` または `codex exec`）
4. report：観点ごとの提案を Markdown のレポートにまとめる
5. publish：`publish` を有効にしたリポジトリに、まだ出していない提案を PR か issue として出す（「提案を PR と issue にする」を参照）

normalize は2段で行う。1段目はルールベースで、人間が打った発話と AskUserQuestion への回答だけを候補として取り出し、`candidates.jsonl` に追記する。ツールの結果、hook が差し込んだ文、バックグラウンド処理の通知、サブエージェントへの依頼文、slash command は含めない。slash command で起動した skill は、候補にはしないが、動いていた skill として次の発話の候補に記録する。2段目は LLM で、候補から修正指示を選んで observation にする。ログの大半は人間の発話ではないので、1段目で LLM に渡す量を減らしてコストを抑えられる。

2段目は、候補を1件ずつ `claude -p` に渡し、修正指示を含むものだけを observation にして `observations.jsonl` に追記する。1つの発話に別々の指示があれば、指示ごとに observation を分ける。どこまで処理したかは、候補ごとに `progress.json` に記録する。LLM の呼び出しに失敗した候補は処理済みにしないので、次の実行でその候補からやり直す。observation の `id` は候補の `id` から決めるので、同じ候補を処理し直しても observation は重複しない。リポジトリが分からない候補（`_unknown/`）は、ユーザー単位の観点を有効にしたときだけ、ほかのすべての処理のあとで処理する（「ユーザー単位の設定への提案」を参照）。

候補を1件ずつ渡すのは、まとめて渡すと、一緒に並んだ候補によって observation になるかどうかが変わるため。拾うか迷う候補は拾う側に倒す。これからどうするかの相談や提案と、作業に入るのを待たせただけの発話は拾わない。「〜できるなら〜して」のような条件付きの頼み方は指示として拾う。1回しか出ない指示は、件数の `threshold` に届かないので提案にならない。何件ずつ渡すかを比べた測定は、[measurements.md](measurements.md) の「候補を何件ずつ LLM に渡すか」にある。

1件ずつ渡すと、費用は 20 件ずつ渡していたときの3〜4倍になる。呼び出しは1件ずつ順に行い、同時には呼ばない。順に呼ぶと1件あたり4秒ほどで、既定の `budget_usd`（1ドル）で処理できる 220〜330 件に 15〜22 分かかる。4件を同時に呼ぶと1件あたり1秒ほどに縮むが、費用は変わらず、時間の上限は `budget_usd` で決まっている。定期実行は人が待たずに動くので、1回の実行が 20 分ほどで終わるなら足りるとみた。同時に呼ぶと、上限に達したときに超える金額が同時に呼んだ分だけ増え、失敗した候補より先の候補が処理済みにならないよう進み具合の記録も工夫が要る。

`claude -p` は、セッションを保存しない設定（`--no-session-persistence`）で呼ぶ。保存すると、次の collect が aRefine の呼び出しを人間の発話として拾ってしまうため。ユーザーの設定・hook・MCP サーバーも読み込まない。

`arefine run` は collect・normalize・dispatch・report・publish を続けて実行する。有効な観点が1つもなければ、normalize より前で止めて LLM を呼ばず、publish もしない。`--repo owner/name` を付けると、normalize・dispatch・publish をそのリポジトリだけに絞り、ユーザー単位の処理もしない。collect は LLM を使わないので、絞らずに全体を読む。

「OK」「お願い」のような短い返事は1段目では落とさない。10文字以下の発話にも「日本語で頼む」のような指摘が混じっていて、長さや決まり文句で落とすと取りこぼすためで、手元のログで10文字以下は候補の14%ほどなので、2段目に任せてもコストはあまり増えない。

Claude Code のログでは、`type` が `user` で `origin.kind` が `human` のレコードを人間の発話とみなす。`origin` は 2.1.291 以降のログにあることを確かめていて、それより古いログで `origin` を持たないものは読み飛ばす。

AskUserQuestion への回答は、ログ上ではツールの結果として記録され、`toolUseResult` に `questions` と `answers` を持つ。選んだ選択肢や自由に書いた回答も人間の判断なので、質問と回答（メモがあればメモも）を1つの候補にする。候補の `kind` は、打った発話なら `prompt`、回答なら `answer` になる。回答を断った記録は定型文しか持たないので取り出さない。

セッションを再開・分岐すると、同じ発話（同じ `uuid`）が別のログファイルにも残る。collect は、すでに取り出した `uuid` の発話と、同じセッションで同じ文面を送り直した発話を取り出さない。観点は件数で提案するかを決めるので、同じ発話を何度も数えないようにするため。別のセッションで同じことを言ったものは、繰り返し出た指摘として別々に数える。

候補には、発話の前後のやり取り・そのとき動いていた skill / agent・読み込まれていた指示ファイルを付ける（「候補（candidate）の形式」を参照）。発話だけでは、何に対する指示なのか、訂正が通ったのか、どこに書けば次から効くのかを決められないため。前後を読むために、collect は新しく書き込まれたログを先頭から読み直し、前回より後に書かれた発話だけを候補にする。手元のログ 272 ファイル（595MB）を初めて読むと 7.5 秒かかった。1日に書き込まれるのは 49 ファイル・125MB ほどで、定期実行で毎回読み直しても支障はない。

最後の発話は、次の発話が来るか、ログに最後に書かれたレコードから 30 分たつまで候補にしない。返事がまだ書かれていない発話を候補にすると、候補は追記だけなので、あとから前後のやり取りを足せないため。30 分たてば、次の発話なしで候補にする。30 分は測っていない仮の値で、30 分以上あけて同じセッションで会話を続けた場合も、次の発話なしで候補になる。

normalize の2段目には、発話と一緒に前後のやり取り（`context`）を渡す。`context` を持たない古い候補は、発話だけで判断させる。拾うのは、直前の AI の出力や操作に人の望みと違う点があってそれを指摘した発話と、「今後は」のようにこれから先の進め方を言い切った発話で、どちらも別の日の別の作業でも通用するものに限る。直前の AI の出力に違う点を指摘せず、次の作業を頼んだだけの発話は拾わない。AI が直前に方針を提案していても、了承の返事は拾わない。前後のやり取りは発話が何に向けたものかを知るためだけに使い、AI の出力に書かれた方針や提案は拾わない。

訂正が AI に通ったか（observation の `landed`）は、AI の返答と人の次の発話までで決める。LLM にはそれより後のやり取りを渡していないので、測定の正解もこの範囲で付けた。次の発話がない候補と、AI が返事をする前に人が送り直した候補（AI の返答が空の候補）は、LLM の答えにかかわらずコードで `unknown` にする。材料がない候補を LLM に推測させないため。手元の実際の候補 1,111 件のうち、AI の返答が空で次の発話がある候補は 53 件（4.8%）あった。

前後のやり取りを渡したあとの取りこぼしと拾いすぎは、[measurements.md](measurements.md) の「前後のやり取りを渡したあと」にある。初めて判定する候補は、1件あたり $0.006〜0.013 かかる。1日の候補を既定の `budget_usd`（1ドル）の1回の実行で処理しきれない日があり、処理しきれなかった候補は次の実行に回る。

ログは zod のスキーマで読む。`origin.kind` が `human` のように人間の発話の印はあるのに、ほかのフィールドが想定と違うレコードは、取り出さずに件数だけ数え、`arefine collect` の出力で知らせる。ログの形式が変わったときに、発話を黙って読み飛ばさないようにするため。

### 入力ソース

| 入力 | 読み取り元 | 対応時期 |
| --- | --- | --- |
| Claude Code のセッションログ | `~/.claude/projects/` 以下の jsonl | M1 |
| Codex のセッションログ | `~/.codex/sessions/` 以下の jsonl | M4 |
| PR レビューコメント | gh で取得 | プロジェクト導入後 |

セッションログの形式は安定した公開仕様ではない前提で扱う。読み取りはソースごとのアダプタに閉じ込め、形式が変わってもアダプタだけを直せばよいようにする。

### 候補（candidate）の形式

`arefine collect` が `candidates.jsonl` に追記する1行の形。M2 の normalize の2段目はこれを読んで observation を作る。

```json
{
  "id": "1f0c…",
  "kind": "prompt",
  "at": "2026-11-06T01:12:00.000Z",
  "source": "claude-session",
  "repo": "owner/repo",
  "cwd": "/Users/me/works/repo",
  "text": "コンポーネントで fetch を直接呼ばないで",
  "ref": { "session": "…", "log": "/Users/me/.claude/projects/…/….jsonl" },
  "context": {
    "before": "…UserList で fetch を呼ぶようにしました。",
    "commands": ["bun run test src/UserList.test.tsx"],
    "after": "api/users.ts の関数を使うように直します。…",
    "next": "テストも直して"
  },
  "invocations": {
    "active": [{ "kind": "skill", "name": "build", "dir": "/Users/me/works/repo/.claude/skills/build" }],
    "recent": [
      { "kind": "skill", "name": "build", "dir": "/Users/me/works/repo/.claude/skills/build" },
      { "kind": "agent", "name": "Explore", "dir": null }
    ]
  },
  "instructions": [
    { "path": "/Users/me/.claude/CLAUDE.md", "type": "User" },
    { "path": "/Users/me/works/repo/AGENTS.md", "type": "Project" },
    { "path": "/Users/me/works/repo/.claude/skills/build/SKILL.md", "type": "Skill" }
  ]
}
```

- `id`：セッションログのレコードの `uuid`
- `kind`：打った発話なら `prompt`、AskUserQuestion への回答なら `answer`。`answer` の `text` は「質問: …」「回答: …」「メモ: …」の行を質問ごとにまとめたもの
- `repo`：分からなければ `null`（そのときは `_unknown/` に入る）
- `ref.log`：元のセッションログのパス
- `context`：発話の前後のやり取り。前後の区切りは、人が打った発話（slash command を含む）と AskUserQuestion への回答にする
  - `before`：前の区切りからこの発話までの AI の出力の、末尾 700 字。考えている途中の文と API エラーの通知は含めない
  - `commands`：前の区切りからこの発話までに AI が実行しようとした Bash のコマンドの、最後の 3 件。1 件 500 字まで。結果が返っていない（人が止めた）コマンドも含める。`risk_kind` の判定で、何を止めた発話かを知るのに使う
  - `after`：この発話から次の区切りまでの AI の出力の、先頭 700 字
  - `next`：次の区切りの先頭 300 字。slash command なら「/名前 引数」の形。次の区切りがないまま 30 分たてば `null`
- `invocations`：動いていた skill / agent。`active` は前の区切りからこの発話までに動いたもの、`recent` はセッションの初めからこの発話までに動いたものを、重複を除いて新しい順に 6 件まで
  - `kind`：`skill` か `agent`
  - `name`：skill は Skill ツールに渡した名前か slash command の名前、agent はサブエージェントの種類（指定がなければ `general-purpose`）
  - `dir`：skill の置かれたフォルダ。どこにある skill か（リポジトリの中・ユーザー単位・プラグイン）を見分けるのに使う。同じセッションで呼び直した skill はログに置き場が残らないことがあるので、前に分かった置き場を引き継ぐ。agent と、置き場が一度も分からなかった skill は `null`
- `instructions`：この発話に返答するときに読み込まれていた指示ファイルの、パスと種別。本文は持たない。種別は Claude Code のログの値（`User`・`Project`・`Local`・`AutoMem`）か、skill なら `Skill`。最後の compact より後に読み込まれたものだけを数える。書いてあるのに守られなかった指示を、書き直すか置き場を移すかを決める材料にする
- 前後の長さと件数（700 字・700 字・300 字、Bash 3 件・500 字、`recent` 6 件）は、ひとまずの値
- `context`・`invocations`・`instructions` を持たない古い行もそのまま読む。保存済みの候補に後から付け直すことはしない

### observation の形式

`observations.jsonl` の1行の形。スキーマは packages/core/src/pipeline/observation.ts にある。

```json
{
  "id": "obs_1f0c…_1",
  "at": "2026-11-06T01:12:00.000Z",
  "source": "claude-session",
  "repo": "owner/repo",
  "cwd": "/Users/me/works/repo",
  "summary": "コンポーネントで fetch を直接呼ばない",
  "stated_as_rule": false,
  "risk_kind": null,
  "landed": "yes",
  "scope": "project",
  "invocations": {
    "active": [{ "kind": "skill", "name": "build", "dir": "/Users/me/works/repo/.claude/skills/build" }],
    "recent": [{ "kind": "skill", "name": "build", "dir": "/Users/me/works/repo/.claude/skills/build" }]
  },
  "ref": { "candidate": "1f0c…", "session": "…", "log": "/Users/me/.claude/projects/…/….jsonl" }
}
```

- `id`：`obs_<候補の id>_<その候補の中での連番>`
- `source`：`claude-session` / `codex-session` / `pr-review`
- `cwd`：発話したときの作業フォルダ。観点がリポジトリのファイルを読むときに使う
- `summary`：指示の中身を「〜しない」「〜する」の形で書いた1文
- `stated_as_rule`：人が「今後は」「必ず」「二度と」「覚えておいて」「ルールにして」のように、これから先も守るルールとして言い切ったなら `true`。normalize の2段目で、発話の言い方から判定する。指示がどれだけ重要かでは判定しない。このフィールドがない古い行は `false` として読む
- `risk_kind`：AI がその指示に反したときに起きることの種類。`data-loss`（データや履歴が消える・書き換わる）、`leak`（秘密情報や外に出せない情報が手元の外に出る）、`outbound`（手元の外に反映・送信される）のどれかで、どれにも当たらなければ `null`。normalize の2段目で判定する（「最初の観点：再発防止」を参照）。このフィールドがない古い行は `null` として読む
- `landed`：訂正が AI に通ったか。`yes`（AI が受け入れ、人が次の発話で同じ点を言い直していない）、`no`（人が次の発話で言い直した、または自分で引き取った）、`unknown`（判断できない）のどれか。normalize の2段目で判定する（「処理の流れ」を参照）。通らなかった訂正も observation にし、件数に数える。このフィールドがない古い行は `unknown` として読む
- `repo`：指示が出たリポジトリ。`_unknown/` の候補から作った observation は `null`
- `scope`：その指示がどこまで通用するか。`project`（そのリポジトリでだけ通用する）か `user`（どのリポジトリでも通用する本人の好みや進め方）のどちらか。normalize の2段目で判定する。`user` の observation はユーザー単位のまとまりで数え、リポジトリの観点には渡さない（「ユーザー単位の設定への提案」を参照）。値そのものは観点に渡さない。このフィールドがない古い行は `null` として読み、リポジトリで数える
- `invocations`：発話のときに動いていた skill / agent。候補の `invocations` を、normalize が LLM を通さずにそのまま写す（形は「候補（candidate）の形式」を参照）。いまは観点に渡していない。使い方を SKILL.md に書く観点ができたら渡す。ログから読める事実で観点に依存しないので、共通形式に入れる。記録がない古い行は `null`、記録があって何も動いていなければ空の配列になる
- `ref`：元の記録への参照
- 以前の行にある `guidance_id` と `evidence` は読み捨てる。どちらもセルフレビューの取り込みのための項目で、取り込みはやめた
- observation は観点に依存しない共通形式にする。観点固有の情報はここに足さない

### 保存場所

データと設定は `~/.arefine/` に置く。環境変数 `AREFINE_HOME` で別の場所に変えられる。

```
~/.arefine/
├── config.yaml           # ユーザー単位の設定
├── cursors.json          # セッションログのファイルごとに、どこまで候補にしたか
├── run.lock              # collect・run の実行中だけある。中身は実行している pid
├── logs/
│   └── run.log           # 定期実行の出力
├── <owner>__<repo>/
├── _user/                # ユーザー単位の設定への提案。中身はリポジトリのフォルダと同じ形
└── _unknown/             # どのリポジトリでの会話か分からないもの
```

1つのセッションの途中で別のリポジトリに移ることがあるので、読み込み位置はリポジトリごとに分けず、ログのファイルごとに持つ。リポジトリは発話の `cwd` から `git remote get-url origin` で求め、削除済みの worktree や git でないフォルダの発話は `cwd` を記録したうえで `_unknown/` に入れる。

手元のログでは発話の約15%が `_unknown/` に入る。大半は collect より先に削除された worktree と、git でない作業用のフォルダで、hook でセッション終了ごとに collect を走らせれば減らせる。ただ、普段の作業を止めないことを改善の精度より優先し、いまは減らす仕組みを入れない。`_unknown/` の候補は、ユーザー単位の提案のためにだけ使う（「ユーザー単位の設定への提案」を参照）。

リポジトリごとのディレクトリの中身は次のとおり。

```
<owner>__<repo>/
├── config.yaml           # リポジトリ単位の設定（置くときだけ。「設定」を参照）
├── clone/                # PR を作るための、aRefine 専用の clone（「提案を PR と issue にする」を参照）
├── candidates.jsonl      # normalize の1段目で取り出した人間の発話と回答
├── observations.jsonl    # 追記専用の観測ログ
├── progress.json         # normalize と、観点ごとの dispatch をどこまで処理したか
├── refiners/
│   └── prevent/
│       ├── registry.json # 観点ごとの指示のまとまりと判定（「指示のまとまり」を参照）
│       ├── proposals.jsonl # 観点が出した提案（「提案を PR と issue にする」を参照）
│       └── published.json  # 提案ごとに、出した issue と PR とその状態、または出さなかった理由
└── reports/
    ├── 2026-11-06.md     # 日付ごとのレポート。同じ日の実行は追記する
    ├── index.jsonl       # レポートを書いた実行ごとの時刻・パス・提案の件数
    └── read.json         # どこまで読んだか（「提案を知らせる」を参照）
```

ほかの候補と見送った理由は次のとおり。

| 候補 | 見送った理由 |
| --- | --- |
| `~/.local/share/arefine/`（XDG） | macOS では見つけにくい |
| `~/.claude/plugins/data/<id>/`（`CLAUDE_PLUGIN_DATA`） | Claude Code 専用で、CLI 単体や Codex から使いにくい |
| `~/.agents/arefine/` | `~/.agents/` はスキル置き場の慣習で、データ置き場の取り決めがない |

### 定期実行

`arefine schedule` は、`arefine run` を launchd から定期実行するための plist を `~/Library/LaunchAgents/com.github.sena-m09.arefine.run.plist` に書き出し、登録と解除のコマンドを表示する。登録は利用者が自分で行う。

```sh
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.github.sena-m09.arefine.run.plist   # 登録
launchctl bootout gui/$(id -u)/com.github.sena-m09.arefine.run                                  # 解除
rm ~/Library/LaunchAgents/com.github.sena-m09.arefine.run.plist
```

- 頻度と時刻は config.yaml の `schedule` と `schedule_time` から plist を作るときに決まる。頻度や時刻を変えたときや Node を入れ替えたときは、`arefine schedule` をやり直し、bootout してから bootstrap し直す
- 時刻を決めて動かす（`StartCalendarInterval`）。時刻はそのマシンのローカル時刻で、スリープ中に過ぎた分は、起きたときに1回だけ動く
- launchd から起動すると PATH がほぼ空になり、`claude` と `git` が見つからない。そのため plist に、書き出したときの `PATH` と、設定されていれば `AREFINE_HOME`・`CLAUDE_CONFIG_DIR` を書く。Node と cli.ts も絶対パスで書くので、plist は使い続けるチェックアウトで書き出す
- 出力は `~/.arefine/logs/run.log` に追記する。各回の頭に日時の行を書く
- 失敗したときだけ macOS の通知を出す（下を参照）
- 普段の作業を止めないよう、`ProcessType: Background` と `LowPriorityIO` で優先度を下げる。launchd のジョブなので、失敗しても作業中のセッションには影響しない

plist は node を直接起動せず、`/bin/sh -c` で `arefine run --scheduled` を動かし、終了コードが 0 以外なら `osascript` の `display notification` で「定期実行が失敗しました。ログ: <run.log のパス>」と通知する。終了コードはそのまま launchd に返す。cli.ts の中で通知せず sh で包むのは、Node を入れ替えて plist の node のパスが古くなったときのように、cli.ts が動き出す前に落ちた場合も拾うため。そのかわり通知の本文に理由は入らないので、理由は run.log で見る。通知は依存を増やさないよう `osascript` で出す。本文は AppleScript の文字列に埋め込まず引数で渡し、パスに `"` が含まれても壊れないようにしている。通知をクリックしてもログは開かない。

失敗とみなすのは終了コードが 0 以外のときで、claude を起動できない、未ログインや使用上限で `claude -p` がエラーを返した、LLM の出力の形が違った、設定ファイルを読めなかった、がこれに当たる。lock で飛ばしたとき、`budget_usd` の上限で残りを次に回したときは 0 で終わるので通知しない。有効な観点がないときは、手で run したなら 0 で終わるが、`--scheduled` を付けた定期実行では 1 で終わり、通知する。定期実行を登録したまま観点を有効にしていないと、何もしない実行が誰にも気づかれずに続くため。形式を読めない発話があったときは run.log に警告を出すだけで、通知しない。

collect と run は、`~/.arefine/run.lock` で同時に1つしか動かないようにする。ロックを取れなかった実行は、何もせずに正常終了する。手で動かした run と定期実行が重なっても、候補や observation が二重にならないようにするため。ロックの中身は pid で、その pid のプロセスがもう動いていなければ、前の実行が途中で落ちた残りとみなして取り直す。observe は追記するだけなのでロックを取らない。

### 提案を知らせる

レポートは書くだけだと、自分で見に行かないと気づけない。提案は AGENTS.md やリンターの設定を直す話なので、そのリポジトリで作業を始めるときに見えるようにする。Claude Code のプラグイン（`plugin/claude-code/`）の SessionStart hook が、作業フォルダのリポジトリにまだ読んでいない提案があれば、件数とレポートのパスを知らせる。ユーザー単位の設定への提案は、どのフォルダで作業を始めたときにも知らせる。ユーザー単位の指示は、どのセッションにも効くため。

どこまで読んだかは、リポジトリごとに時刻を1つだけ持つ。run は提案のあるレポートを書くたびに `reports/index.jsonl` に `{ "at": "<実行の時刻>", "report": "<パス>", "proposals": <件数> }` を1行足す。`arefine ack` は、`reports/read.json` に `{ "read_until": "<時刻>" }` を書く。`at` が `read_until` より新しい行が、まだ読んでいない提案になる。

- レポートのファイル単位で既読にしないのは、同じ日の実行が同じファイルに追記されるため。ファイルを既読にすると、そのあとに足された提案が隠れる
- `read_until` には ack した時刻ではなく、index.jsonl のいちばん新しい `at` を書く。ack と同時に動いていた run の提案を、本人が見る前に既読にしないため
- run は index.jsonl に追記するだけ、ack は read.json を書くだけなので、2つが同じファイルを書き換えない。ack はロックを取らない
- 提案1件ずつは既読にしない。取り入れたかどうかは registry.json の `resolved_at` で別に測っている

既読にするのは、利用者が `arefine ack` を実行したときだけ。リポジトリのフォルダで実行するとそのリポジトリの提案をすべて既読にし、`--repo owner/name` でも指定できる。ユーザー単位の設定への提案は `arefine ack --user` で既読にする。知らせた時点で既読にすると、別の作業で開いたセッションで見落としたときに二度と出ず、worktree を並べて開くと最初の1つで消えてしまう。レポートを開いたことは、エディタで開いた場合を含めて知る手段がない。

hook は次のように動く。

- 新規の起動と再開（matcher `startup|resume`）のときだけ動く。`/clear` や compact では出さない
- 入力の `cwd` に対して `git remote get-url origin` を1回呼び、collect と同じ規則で owner/repo を求める。gh は使わない。worktree でも origin が同じなので、元のリポジトリと同じ提案が出る
- 利用者向けの `systemMessage` に「<owner/repo> にまだ読んでいない提案が N 件あります」、新しいものから3つまでのレポートのパス、`arefine ack` の案内を出す。ユーザー単位の設定への提案も、同じ形で `arefine ack --user` の案内と一緒に出す。Claude 向けの `additionalContext` にも同じ件数とパスを渡し、利用者に聞かれたときだけ触れ、読み終えたと言われたら `arefine ack` を実行するよう添える。`claude -p` で確かめると、`additionalContext` は Claude のコンテキストに入り、`systemMessage` は入らなかった
- リポジトリについては、git のフォルダでない、origin がない、提案がない、すべて読んだ、のどれかなら何も出さない。ユーザー単位の設定への提案は、作業フォルダにかかわらず、読んでいない提案があれば出す。どこで失敗しても何も出さずに終了コード 0 で終わり、セッションの開始を妨げない
- LLM は呼ばない。git の呼び出しと小さなファイル2つの読み込みだけで、手元では 60〜100ms で終わる。timeout は 5 秒にしている

hook は依存のない単体の TypeScript で書き、Node の型の除去でそのまま動かす。プラグインはインストールすると `~/.claude/plugins/cache/` にコピーされ、同じリポジトリの `packages/core` を読み込めないため。そのぶん、owner/repo の求め方と index.jsonl・read.json の読み方をコアと hook の2か所に持つことになる。片方だけ直して hook が黙って何も出さなくならないよう、remote の URL の例（`packages/core/test/fixtures/remote-urls.json`）を両方のテストで使い、コアの `writeReport` と `arefine ack` が書いたファイルを hook に読ませるテストを置いている。hook では zod を使えないので、形を手で確かめ、読めない行は数えない。

知らせる文面は `arefine ack` をそのまま載せるので、`arefine` が PATH にあることを前提にする（README を参照）。

### 提案を PR と issue にする

観点の提案は、レポートに書くのと一緒に、観点ごとの `proposals.jsonl` に1件1行で残す。`arefine run` は、レポートを書いたあとに、まだ出していない提案を PR か issue として出す。`arefine publish` は同じことを run を待たずに行い、`arefine publish --dry-run` は、まだ出していない提案を、どのリポジトリにどの形で出すか、出さないならなぜかの一覧にして表示する。

```json
{
  "at": "2026-12-04T03:00:00.000Z",
  "title": "fetch を直接呼ばない決まりを rule にする",
  "change": "…",
  "groups": ["I-001"],
  "files": ["/Users/me/works/repo/.claude/rules/fetch.md"],
  "delivery": "pr",
  "risky": false,
  "loosens_approval": false,
  "workdir": "/Users/me/works/repo"
}
```

- `files`・`delivery`・`loosens_approval` は観点が返す。`loosens_approval` は、提案どおりに直すと、AI が人の承認や確認を待たずに進める範囲が広がるか。`risky` は、根拠のまとまりに `risk_kind` が付いた observation があるか。`workdir` は、観点に読ませた作業フォルダ
- ユーザー単位の設定への提案も、同じ規則で出す先を決める。`_user/config.yaml` の `checkout` に、ユーザー単位の設定を管理しているリポジトリを書くと、観点はその中のファイルを挙げるので、そのリポジトリに出せる。`checkout` がなければ、作業フォルダの外のファイルになり、レポートにだけ残る
- どのリポジトリへの提案かは、観点の答えでなく、`files` の場所からコアが決める。ファイルがあるフォルダで `git remote get-url origin` を求める。作業フォルダの外のファイル（ユーザー単位の設定など）、リポジトリが分からないファイル、2つ以上のリポジトリにまたがる提案は、レポートにだけ残す
- 出すのは、出す先のリポジトリの config.yaml に `publish` があるときだけにする。`publish.account` に、使う GitHub アカウントを書く。まとめ先の `publish` は、`include_repos` のリポジトリには及ばない
- 観点が `pr` と答えても、`.claude/settings.json`・`.claude/hooks/`・`.github/`・`.husky/`・`lefthook.yml` を書き換える提案と、`risky` か `loosens_approval` の提案は `issue` にする。パスはどの階層にあっても当て、`.claude/` は `claude/` でも当てる。ユーザー単位の設定を管理するリポジトリでは、`claude/settings.json` のように点の付かない名前で置くことがあるため
- タイトルと本文に、手元のパス、ほかのリポジトリの名前、根拠のまとまりに入った発話のどれかが入っていれば出さない。発話は、20 字続けて同じ部分が本文にあり、その 20 字に英数字と記号以外の文字が 5 字以上あれば、そのまま写したとみなす。英数字と記号だけの部分を比べないのは、発話に貼り付けたパスやコードが、本文に書いた同じパスと一致してしまうため。そのかわり、英語だけで書いた発話は写しても見つけられない。12 字に満たない発話は比べない
- 根拠のまとまりが分からない提案は出さない。同じまとまりから issue か PR を一度出したら、そのまとまりから出た別の提案は出さない
- PR と issue にはラベル `arefine` を付ける。リポジトリにラベルがなければ作り、あれば変えない。aRefine が出して開いたままの issue と PR がそのリポジトリに 10 件あれば、新しく出さずに次の実行に回す。1回の実行で出す数には上限を設けない
- gh は `GH_TOKEN` に `gh auth token --user <publish.account>` のトークンを渡して呼び、gh でいま有効になっているアカウントは切り替えない

PR は次の順で出す。

1. ブランチ名を提案から決める（`arefine/<観点>/<まとまりの id>-<提案のハッシュ 8 桁>`）。その名前で開いた PR がすでにあれば、書き換えずにその PR を記録する。PR を作ってから記録するまでのあいだに止まっても、次の実行で LLM に払い直さないため
2. `publish.account` に出す先への push の権限があるかを gh で確かめ、無ければ止める。書き換えのあとの push で初めて失敗すると、実行のたびに LLM に払い続けるため。`<owner>__<repo>/clone/` に、出す先のリポジトリを clone する。あれば fetch し、origin の既定のブランチから作り直す。origin が出す先と違えば止める
3. `claude -p` を `clone/` で起動し、どう書き換えるかを答えさせる。渡す道具は Read・Glob・Grep だけで、claude はファイルに書き込まない。答えは、ファイルごとに、いまの中身からそのまま写した部分（`old_text`）と置き換えたあとの文（`new_text`）の組で返させる。`old_text` が空なら新しいファイルとする。あわせて、書き換えたか（`edited`）、もう取り入れてあるか（`already`）、既定のブランチのファイルが提案と食い違っていて書き換えられないか（`conflict`）を答えさせる。読み込みは、起動したフォルダの外を Claude Code が許可を求めて止めるので、`-p` では外を読めない
4. `already` なら出さない。`conflict` なら、PR にせず同じ提案を issue として出す。clone は origin の既定のブランチから作り、提案は手元のチェックアウトから作るので、まだ push していない変更をもとにした提案は当てられない。出さないままにすると利用者が気づけないので、issue にする。`edited` なら、答えの書き換えをコアが `clone/` に当てる。書き換えるファイルが提案の `files` に無い、`old_text` がファイルにちょうど 1 回だけ出てこない、書き換える先がフォルダや symlink などの普通のファイルでない、`clone/` の外を指す、のどれかなら、どのファイルにも書かずに、PR にせず同じ提案を issue として出す
5. 差分を見て、空なら出さない。足した行に手元のパス・ほかのリポジトリの名前・根拠の発話が入っていれば、PR にせず同じ提案を issue として出す
6. コミットして force push し、既定のブランチへの PR を作る。Draft にはしない

git は、利用者のグローバル設定とシステム設定を読まずに動かす（`GIT_CONFIG_GLOBAL=/dev/null`・`GIT_CONFIG_NOSYSTEM=1`）。利用者の credential helper が別のアカウントのトークンを渡したり、hook や署名の設定が定期実行で動いたりしないため。push のトークンは環境変数で渡す credential helper から渡し、コミットの作者は `publish.account` の noreply アドレスにする。hook は `core.hooksPath=/dev/null` で止める。

```yaml
# ~/.arefine/acme__workspace/config.yaml
publish:
  account: alice
```

出した結果は、観点ごとの `published.json` に提案1件につき1件残す。提案は `at` と `title` で見分ける。PR か issue を作ったら、その場で1件書き足すので、途中で止まっても同じ issue を2回作らない。出さないと決めた提案（本文に出せないものが入っている、出す先が決まらない、根拠のまとまりが分からない、同じまとまりから出し済み、書き換えても差分が出なかった、もう取り入れてあると claude が答えた）も残し、次の実行で判断し直さない。`publish` が無い、開いたままの数が上限、LLM の予算を使い切った、gh か git か claude が失敗した、のどれかで出さなかった提案は残さず、次の実行で判断し直す。

`arefine run` は、dispatch の前に、`published.json` の開いたままの issue と PR の状態を gh で確かめる。マージされた PR と completed で閉じた issue は取り入れた（`adopted`）、それ以外で閉じたものは取り入れなかった（`rejected`）とする。取り入れなかったまとまりは、observation が増えても判定に回さない。これを dispatch の前に行うのは、閉じられた日の実行で判定し直してしまわないため。状態は registry.json でなく `published.json` に持つ。registry.json は dispatch に失敗すると書かれないので、別の処理の結果を混ぜると失われる。

## 観点の仕様と設定

観点（refiner）は「observation を受け取り、提案を返す」ディレクトリ単位の部品で、`refiners/` 以下に置く。コアは観点の中身を知らず、自作の観点を外部ディレクトリから追加できる。

### 観点ディレクトリの形

```
refiners/prevent/
├── refiner.yaml       # 名前・説明・使う入力・既定の設定
├── SKILL.md           # 判定手順（エージェントが読む）
└── scripts/           # 任意：ルールのテスト実行など
```

```yaml
# refiner.yaml
name: prevent
description: 繰り返し出ている修正指示ごとに、同じ訂正を二度させないためにいちばん合う手段を選んで提案する
inputs: [claude-session, codex-session]
default_enabled: false
former_names: [lint]
judge:
  threshold: 3
  rejudge_after: 3
  flags: [stated_as_rule, risk_kind]
```

`judge` は、指示のまとまりを観点の判定に回す条件。コアは、今回 observation が入ったまとまりにこの条件を当てる。

- `threshold`：まだ判定していないまとまりを、判定に回す件数
- `rejudge_after`：判定済みのまとまりを判定し直す、判定したときから増えた件数
- `flags`：件数に届いていなくても判定に回す、observation の印。`stated_as_rule` は `true` のとき、`risk_kind` は `null` でないときに当たる。今回入った observation だけを見る

`judge` を書かない観点は、observation が入るたびに呼ぶ（`threshold` と `rejudge_after` が 1、`flags` がない）。

dispatch は、観点ごとに2回 `claude -p` を呼ぶ。1回目で、まだ渡していない observation（最大100件）を指示のまとまりに振り分ける（「指示のまとまり」を参照）。判定に回すまとまりがなければ、2回目は呼ばない。2回目は `SKILL.md` をシステムプロンプトにして観点を実行し、判定に回すまとまり（`due` が `true`）と判定済みのまとまり、それらに今回入った observation、判定に回す条件、config.yaml にあるその観点の設定を渡す。まとまりには、前の実行で入った分も含めた observation の `landed`・`risk_kind` ごとの件数と、observation が出たリポジトリの一覧も付ける。観点に渡す observation は今回入った分だけなので、前の実行で入った通らなかった訂正や印を、判定のときに見落とさないようにするため。observation の `source` が観点の `inputs` にないものは渡さない。リポジトリの観点には、`scope` が `user` の observation を渡さない。入力の頭には、提案先（リポジトリか、ユーザー単位の設定か）を書く。発話の `cwd` が残っていれば、そこを作業フォルダにして Read・Grep・Glob だけを使えるようにする。観点はリポジトリの AGENTS.md やリンターの設定を読めるが、ファイルは書き換えられない。observation は、指示が出たときの作業フォルダ（`cwd`）も付けて渡す。まとめ先の観点が、指示がどのリポジトリでの作業で出たかを見分けられるようにするため。

`former_names` は、名前を変えた観点の以前の名前。config.yaml で以前の名前を有効にしていると、run は観点を動かさず、新しい名前に書き換えるよう示す。

観点が守る約束：

- 出力は、判定の一覧（`judgments`）、提案が取り入れられたと確かめたまとまり（`resolved`）、提案の一覧（`proposals`）
- 判定には、まとまりの id、取り入れられたかを次の判定で確かめられるか（`trackable`）、観点が次の判定で使う記録（`state`）を含める。コアは `state` の中身を読まずに registry.json に保存し、次の実行でそのまま観点に渡す
- 各提案にタイトル（`title`）、根拠になったまとまりの id（`groups`）、Markdown で書いた変更案（`change`）、書き換えるファイルの絶対パス（`files`）、出す形（`delivery`。`pr` か `issue`）、承認や確認を省く方向の変更か（`loosens_approval`）を含める。コアがこれを `reports/<日付>.md` にまとめる。根拠には、まとまりの件数と、それが何セッションにまたがるかを書き、まとまりに入っている observation の id を前の実行の分も含めて載せる
- 観点は自分でファイルを書けないので、状態は判定の `state` に入れて返す（コアの observations.jsonl は書き換えない）
- 既定の観点もすべて `default_enabled: false`。使う人が明示的に有効化する

振り分けと観点の実行のどちらかに失敗したら、どちらの結果も残さず、次の実行で同じ observation から振り分け直す。

### 指示のまとまり

観点は「同じ指示が何回出たか」で提案するかを決めるが、1日1件ずつ出る指示は、1回の実行の中で数えると永遠に `threshold` に届かない。そのため、中身が同じ指示の observation を、実行をまたいで「指示のまとまり」に集め、観点ごとに `<owner>__<repo>/refiners/<観点>/registry.json` に残す。

```json
{
  "groups": [
    {
      "id": "I-001",
      "summary": "コンポーネントで fetch を直接呼ばない",
      "observation_ids": ["obs_1f0c…_1", "obs_7a2e…_1", "obs_9b3d…_2"],
      "judged_at": "2026-11-06T03:00:00.000Z",
      "count_at_judgment": 3,
      "trackable": true,
      "resolved_at": null,
      "state": { "mechanism": "hook", "reason": "…", "target": "<置き場所>", "tools": { "<道具の名前>": "<version>" } }
    }
  ],
  "unassigned": []
}
```

- `id`：コアが `I-001` から連番で振る
- `summary`：指示の中身を「〜する」「〜しない」の形で書いた1文。振り分けのときに LLM が書く
- `observation_ids`：まとまりに入った observation。件数はコアがここから数える
- `judged_at`・`count_at_judgment`：観点が最後に判定した日時と、そのときの件数。観点が判定を返したときにコアが書く
- `trackable`・`resolved_at`：提案が取り入れられたかを確かめる対象か、取り入れを確かめた日時（「最初の観点：再発防止」を参照）
- `state`：観点の判定の記録。コアは中身を読まない
- `unassigned`：振り分けに失敗した observation。次の実行でもう一度振り分ける

振り分けは、観点の実行とは別の `claude -p`（sonnet）で行う。既存のまとまりの id・1文・件数と、新しい observation の `summary` を渡し、既存のまとまりに入れるか、新しいまとまりを作るかを返させる。observation は id でなく `o1` のような短い key で渡し、コアが元の id に戻す。返ってきた key やまとまりの id が入力にないもの、振り分けの漏れは `unassigned` に回す。

すでにまとまりに入っている observation は、読み直しても振り分け直さない。registry.json を書いてから dispatch の位置を進めるので、その間で止まっても同じ observation が2回数えられない。registry.json がないときは、dispatch の位置を無視して observations.jsonl を最初から振り分ける。M2 で観点に渡し終えた observation も、これでまとまりに入る。

振り分けの誤り（違う指示を同じまとまりに入れる、同じ指示で別のまとまりを作る）は自動では直らない。気づいたら registry.json を手で直す。

件数は observation の数で数え、セッションの数では数えない。1 つのセッションの中で同じ訂正を何度も言い直したものにも、取り入れる価値のある提案があったため。手元のデータでは、1 つのセッションの中だけで `threshold` に届いたまとまりが 3 つあり、そのうち 1 つの提案を取り入れた。ただ、1 つのセッションの中の繰り返しは、その作業だけの話のこともある。人がどちらかを見分けられるように、レポートの根拠には件数と一緒に、それが何セッションにまたがるかを載せる。

### 設定

| 置き場所 | 用途 |
| --- | --- |
| `~/.arefine/config.yaml` | ユーザー単位。観点の有効化、自作観点の追加、費用の上限、定期実行の頻度と時刻 |
| `~/.arefine/<owner>__<repo>/config.yaml` | リポジトリ単位。そのリポジトリでだけ、観点の有効化と設定値を上書きし、自作観点を足す |
| `~/.arefine/_user/config.yaml` | ユーザー単位の設定への提案。観点の有効化と設定値、観点に読ませるチェックアウト（「ユーザー単位の設定への提案」を参照） |

```yaml
budget_usd: 1
refiners:
  prevent:
    enabled: true
    threshold: 3
    rejudge_after: 3
  skills:
    enabled: false
custom_refiners:
  - ~/dev/my-refiners/context
schedule: weekly
schedule_time: "08:30"
```

`budget_usd` は1回の実行で LLM に使ってよい金額の上限（ドル）で、既定は1。`schedule` は定期実行の頻度で、`daily`（毎日、既定）か `weekly`（毎週月曜）。`schedule_time` は動かす時刻で、`"08:30"` や `"8:30"` のように 0:00〜23:59 で書き、既定は 3:00。観点の設定の `threshold` と `rejudge_after` は、refiner.yaml の `judge` の値を置き換える。1 以上の整数でなければ止める。ほかの設定は、コアは読まずにそのまま観点に渡す。

リポジトリ単位の config.yaml には、`refiners`・`custom_refiners`・`include_repos`・`checkout`・`publish` だけを書ける。`publish` は、そのリポジトリに提案を PR と issue として出すときの設定（「提案を PR と issue にする」を参照）。`refiners` は観点ごとに、書いた項目だけをユーザー単位の値から置き換える。`custom_refiners` はユーザー単位の一覧に足す。ユーザー単位の自作観点をそのリポジトリでだけ外すときは、`refiners` でその観点に `enabled: false` と書く。`budget_usd`・`schedule`・`schedule_time` は1回の実行や定期実行の全体で1つなので、リポジトリ単位に書くと、ファイルの場所と項目を示して止める。

```yaml
# ~/.arefine/acme__widget/config.yaml
refiners:
  prevent:
    enabled: true
    threshold: 1
custom_refiners:
  - ~/dev/my-refiners/widget-only
```

run は、有効な観点をリポジトリごとに決める。観点が1つも有効でないリポジトリは normalize もしないので、LLM の費用がかからない。候補はたまり続け、観点を有効にした次の実行でまとめて処理する。

作業用のリポジトリの下に別のリポジトリをチェックアウトして作業しているときは、その作業用のリポジトリ（まとめ先）に、ほかのリポジトリの指示をまとめて数えられる。まとめ先の CLAUDE.md は下のリポジトリでの作業にも読み込まれるので、どちらで出た指示もまとめ先で直せる。リポジトリごとに数えると、両方で1回ずつ出た同じ指示が `threshold` に届かない。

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

- `include_repos`：まとめるリポジトリ。collect は、これらのリポジトリの発話をまとめ先のフォルダの `candidates.jsonl` に書く。候補の `repo` は元のリポジトリのまま残す。まとめたリポジトリは、run がまとめ先とは別に処理しない。`--repo` にまとめたリポジトリを指定すると、まとめ先を処理する
- まとめる前に元のリポジトリのフォルダに取り出していた候補は、次の collect でまとめ先にも書き写し、まとめ先で判定し直す。元のフォルダの候補・observation・レポートは消さずに残すが、run はもう読まない
- 1つのリポジトリを複数のまとめ先に書くことと、ほかのリポジトリをまとめているリポジトリをさらにまとめることはできない。書いてあれば止める
- `checkout`：観点に作業フォルダとして読ませるチェックアウトの場所。書かなければ、いままでどおり最後の observation の `cwd` を読ませる。まとめ先では、observation の `cwd` が下のリポジトリを指すので、まとめ先の指示ファイルを読ませるには `checkout` が要る。フォルダが見つからなければ止める
- 下のリポジトリで作業を始めたときに、まとめ先の提案を SessionStart hook で知らせることはまだしない

### ユーザー単位の設定への提案

どのリポジトリでも出る書き方や進め方の好みは、リポジトリごとに数えると件数が分かれて `threshold` に届かず、リポジトリのファイルに書いても、ほかのリポジトリの作業には効かない。そのため、normalize が `scope` を `user` とした observation は、リポジトリのまとまりではなく、`~/.arefine/_user/` のユーザー単位のまとまりで数える。

```yaml
# ~/.arefine/_user/config.yaml
refiners:
  prevent:
    enabled: true
    threshold: 2
checkout: ~/works/dotfiles
```

- run は、リポジトリを処理したあと、すべてのリポジトリのフォルダ（`_unknown/` を含む）の `observations.jsonl` から、`scope` が `user` でまだ写していない observation を `_user/observations.jsonl` に写し、リポジトリと同じ形で振り分け・判定・レポート・提案の記録を行う
- ユーザー単位の観点は、`_user/config.yaml` の `refiners` で有効にしたときだけ動く。全体の config.yaml で有効にした観点も、ここでは有効にならない。`_unknown/` の候補を normalize する費用がかかるため。設定値は全体の config.yaml の値を引き継ぎ、`_user/config.yaml` に書いた項目で置き換える
- `checkout` には、ユーザー単位の設定を管理しているリポジトリのチェックアウトを書く。観点はそこを作業フォルダにして読み、書き換えるファイルもその中から挙げる。書かなければ、観点は作業フォルダなしで判定し、提案はレポートにだけ残る
- `_unknown/` の候補は、ユーザー単位の観点のあとで normalize する。費用の上限に達したときに、リポジトリとユーザー単位の判定より後回しにするため。そこで `user` になった observation は、次の実行でユーザー単位のまとまりに入る。`project` になったものは行き先がないので使わない
- `scope` の判定は揺れ、特定のリポジトリの決まりに `user` が付くこともある。観点には observation ごとのリポジトリと、まとまりのリポジトリの一覧を渡し、1 つのリポジトリでしか出ていない、そのリポジトリの決まりにかかわる指示は、ユーザー単位の設定に置かないよう SKILL.md に書く
- この仕組みを入れる前にリポジトリのまとまりに入っていた `user` の observation は、そのまま残す。ユーザー単位のまとまりにも写るので、両方で数えられる。前の判定を消さないため

リポジトリ単位の設定は、リポジトリの中（`<repo>/.arefine/config.yaml`）でなく `~/.arefine/` の下に置く。run は `~/.arefine/` の下のリポジトリごとのフォルダを回していて、リポジトリのチェックアウトの場所を持っていないため。発話の `cwd` からチェックアウトを探すと、worktree が消えていれば読めない。リポジトリにファイルを足さずに済むので、ほかの人のリポジトリでも使える。リポジトリの中に置いてチームで共有する設定は、ほかの人に配るときに考える。

1回の実行で使った LLM の費用を足し合わせ、上限に達したらそれ以降の呼び出しを始めない。処理しきれなかった候補と observation は次の実行に回す。上限に達する直前に始めた呼び出しは最後まで実行するので、使う金額はその1回分だけ上限を超えることがある。観点の呼び出しは1回で数十セントかかることがあり、上限をそのくらい超えることがある。`claude -p` の `--max-budget-usd` には残りの金額ではなく上限そのものを渡し、1回の呼び出しが上限を超えて続いたときの歯止めにだけ使う。`--max-budget-usd` は超えた時点で結果を捨てて止めるので、残りの金額を渡すと、上限の直前の呼び出しが費用だけかかって結果を残さない。

既定で同梱する観点の候補は、再発防止・スキル改善・コンテキストの入れ方の3つ。最初は再発防止（はじめは lint 化として作った）だけを実装する。

## 最初の観点：再発防止

人間が繰り返し指摘した指示について、同じ訂正を二度させないためにいちばん合う手段を選び、提案を出す。観点の名前は `prevent`。

はじめは、リンターで止められるかだけを判定する `lint` 観点として作った。判定は「既存のルールで止める」「自作ルールなら止められる」「機械判定できない」の3つで、3つ目はすべて AGENTS.md への書き足しになり、手元の実際の提案 8 件のうち 6 件がドキュメントへの書き足しだった。指示ファイルは AI へのお願いで、読まれても守られないことがある。必ず守らせたいことは、hook や permissions、テストや構造で縛るほうが効く。そこで、リンターを手段の1つに下げ、強い手段から順に当てはまるかを見る観点に広げた。考え方は、安全工学の「対策の優先順位」（危険をなくす、仕組みで止める、検出する、手順や教育で防ぐ、の順に選ぶ）と同じ。

| 段 | 手段 | 当たるもの |
| --- | --- | --- |
| 1 | `structure` | ディレクトリの分け方・型・依存の向きの制約で、違反するコードが書けない・通らない |
| 2 | `permission` | settings の permissions の deny で、その操作やファイルへの書き込みを禁止する |
| 3 | `hook` | PreToolUse などの hook で、操作の時点で止める・チェックを走らせる |
| 4 | `lint`・`test`・`ci` | 既存・自作のリンターのルール、構造テストやテスト、CI で、マージ前に検出する |
| 5 | `skill`・`rule` | 決まった手順の作業で、skill やパスを指定した rule にして手順を渡す |
| 6 | `scheduled` | 時間とともに溜まるずれを、定期実行のリファクタリングや掃除で直す |
| 7 | `doc` | ほかに当てはまらないとき、指示ファイルに書く |

- 観点は上の段から順に当てはまるかを問い、当てはまる中でいちばん強く、入れる手間と副作用が指示の重さに見合う手段を選ぶ。選ばなかった上の段には、理由を添える
- すでに指示ファイルに書いてあるのに繰り返し出ている指示や、通らなかった訂正（`landed` が `no`）があるまとまりは、指示ファイルより上の段から選ぶ。`risk_kind` が付いたまとまりは、指示ファイルに書くだけの提案にしない
- 手段を選ぶ前に、作業フォルダ（まとめ先なら下のリポジトリも）とユーザー単位の、指示ファイル・hook・permissions・リンター・テスト・CI の設定を読む。すでにある仕組みで止まっている指示は提案にせず、`state` に `already-enforced` と残す。仕組みがあるのに指示が出ていても、指示が仕組みより前に出ていたり、AI がすでに従っていたのに人が言い直したりしていることがある。穴を埋める提案は、仕組みが覆っていない操作や範囲を observation から名指しできるときだけにする
- 状態：指示のまとまりごとの判定を registry.json の `state` に残す（「指示のまとまり」を参照）。`state` は `mechanism`（上の手段か、提案にしなかったときの `already-enforced`・`none`）・`reason`・`target`（置き場所）・`tools`（判定で頼った道具の version）を持つ
- 判定するのは、まだ判定していないまとまりで件数が `threshold`（既定 3）以上になったか、`stated_as_rule` が `true` か `risk_kind` が `null` でない observation が入ったときと、判定済みのまとまりで件数が `count_at_judgment` から `rejudge_after`（既定 3）件以上増えたときで、refiner.yaml の `judge` に書く。ほかに、観点を呼んだときに `state.tools` の道具の version が変わっていれば、観点が判定し直す
- `lint` から `prevent` に名前を変えると、registry.json の置き場所も変わる。前のまとまりと判定は引き継がず、observation を最初から振り分け直して判定し直す。まとまりの id は振り直しになる。振り分け直すと、前は 1 つだったまとまりが 2 つに分かれたり、別々だったものが 1 つにまとまったりすることがある。分かれて件数が `threshold` を下回ったまとまりは、前に提案に出ていても「様子を見る指示」に戻る
- 判定したまとまりだけを提案にする。一度提案した指示を、件数が増えるたびに毎回提案し直さないため
- 置き場は提案先で決める。リポジトリへの提案はそのリポジトリのファイルから、ユーザー単位の設定への提案は、ユーザー単位の設定（`~/.agents/AGENTS.md`、`~/.claude/CLAUDE.md`、`~/.claude/settings.json`、ユーザー単位の skill・rule）の元になっている、`checkout` の中のファイルから選ぶ
- ローカル段階では提案を置くだけで、プロジェクトには自動適用しない

件数と印による条件はコアが当て、当たるまとまりがない実行では観点を呼ばない。リンターなどの道具の version は、観点が `node_modules/<パッケージ名>/package.json` や Gemfile.lock から読むので、コアは当てられない。version が変わったことに気づくのは、そのリポジトリで次に観点を呼んだときになる。提案が取り入れられたかの確かめ（`resolved`）も、観点を呼んだときにだけ行う。

人がルールとして言い切った指示（`stated_as_rule` が `true`）は、件数が `threshold` に届かなくても判定して提案にする。言い切った指示は1回しか出ていなくても重いことが多いため。指示がどれだけ重要かを LLM に採点させるとぶれやすいので、発話の言い方から判定できる言い切りを根拠にする。

言い切っていなくても、取り返しのつかない操作や情報の漏れにつながる指示（`risk_kind` が `null` でない）は、件数が `threshold` に届かなくても判定して提案にする。「待って、そこは共有のブランチだよ」のように止めただけの指示は、言い切りでは拾えないため。重さの度合いは LLM に聞かず、指示が扱う操作が次の3種類のどれに当たるかだけを選ばせる。

| 種類 | 当たるもの |
| --- | --- |
| `data-loss` | ファイルやフォルダの削除、`git reset --hard`、未コミットの変更を捨てる、force push（自分のブランチへのものも含む）、push 済みの履歴の書き換え、DB のデータの削除や上書き |
| `leak` | トークン・鍵・`.env` の中身、別のリポジトリや顧客の名前、生のログを、コミット・投稿・外部のサービスに含める |
| `outbound` | push・merge、本番へのデプロイ、本番の DB に向けたコマンド、パッケージの publish、Slack への投稿、issue や PR へのコメント、メールの送信 |

- 2つ以上に当たるときは `data-loss`・`leak`・`outbound` の順に見て、最初に当たったものにする。共有ブランチへの force push は `data-loss` になる
- 手元の外に出す前に人の承認を求める指示（見せてから投稿する、OK をもらってから PR を作る など）は `outbound` にする。テストや lint を通してから push するような品質の確認は `null` にする
- 手元の外に出す操作を、誰の名前やどのアカウントで行うかの指定は `outbound` にする。違うアカウントで出してしまうと取り消しにくく、1回出ただけでも提案にしてほしいと利用者に確かめた
- 手元の外に出すものの分け方・まとめ方・書き方の指定と、その作業のあいだだけ送信や投稿を控えさせる指定は `null` にする。候補を1件ずつ渡すとこれらにも `outbound` が付いたが、利用者に確かめると、何度か出てから提案になれば足りる指示だった
- リポジトリの中のコードやドキュメントの編集は `data-loss` に入れない。git で戻せ、入れると大半の指示に印が付くため
- 自分のブランチへの force push を `data-loss` に入れるのは、発話からは共有のブランチかどうかが分からないことが多いため
- 「取り返しがつくか」を LLM に問う形にしなかったのは、どこまで戻せたら戻せるとするかを毎回 LLM が決めることになり、度合いの採点と同じようにぶれるため
- 判定は観点でなく normalize で行う。観点に渡すのは observation の `summary` で、「共有の」のような元の発話の文脈は残っていないことがあるため。どの種類の操作についての指示かは指示そのものの性質なので、observation に持たせても観点に依存しない
- registry.json には何も足さない。印の付いた observation が入ったまとまりは、言い切りと同じく判定済みのまとまりになり、どの理由で判定したかはレポートの提案に書く。判定済みのまとまりにあとから印の付いた observation が入っても、判定し直す条件は変えない

種類の判定が回ごとに揃うかの測定は、[measurements.md](measurements.md) の「取り返しのつかない操作の印」にある。

今回 observation が入ったが、まだ一度も判定しておらず、判定に回る条件にも当たらなかったまとまりは、コアがレポートの「様子を見る指示」に一覧で載せる。判定済みで判定し直さなかったまとまりは載せない。様子を見る指示は提案ではないので、まだ読んでいない提案の件数に数えない。様子を見る指示だけのレポートは、知らせない。

提案を取り入れた割合は、提案した仕組みがファイルに入ったかで測る。permissions・hook・既存のリンターのルール・テスト・CI・skill・rule・指示ファイルの文面のように、入ったかをファイルから確かめられる手段で、まだ入っていないまとまりを `trackable` にする。構造の変更と定期実行は、確かめ方を `state.target` に書けるときだけ `trackable` にする。次にそのリポジトリで観点を呼んだとき、`state.target` の仕組みが入っていれば、観点が `resolved` で返し、コアが `resolved_at` を書く。コアは、判定したまとまりの数と、`trackable` のうち `resolved_at` があるものの割合をレポートに出す。

## リポジトリ構成案

コア（CLI）、観点、エージェント向けの配布物を分けて置く。エージェント固有のもの（ログ形式の読み取り、hook）は `sources/` と `plugin/` に閉じ込める。

```
arefine/
├── .claude-plugin/
│   └── marketplace.json      # plugin/claude-code を配る marketplace
├── AGENTS.md                 # 開発ルール
├── CLAUDE.md                 # AGENTS.md を読むよう指示するだけ
├── packages/
│   └── core/                 # arefine CLI（TypeScript / Node）
│       ├── src/
│       │   ├── sources/      # claude-code / codex のアダプタ
│       │   ├── pipeline/     # collect・normalize・dispatch・report
│       │   ├── config/       # ユーザー・プロジェクト設定の読み込み
│       │   └── schedule/     # launchd の plist の書き出し
│       └── test/
│           └── fixtures/     # 手で書いたログのレコード
├── refiners/
│   └── prevent/              # 既定の観点（最初はこれだけ）
├── plugin/
│   ├── claude-code/          # plugin.json、hook（SessionStart で未読の提案を知らせる）
│   └── codex/                # Codex 向けのスキル配置
├── tools/
│   └── lint/                 # oxlint のローカルルール（let・添字ループの禁止）
├── .github/workflows/        # CI（lint・型チェック・テスト）
└── docs/
    ├── design.md             # このドキュメント
    └── measurements.md       # 決めたことの根拠になった測定の記録
```

- CLI は TypeScript（Node）で書く。prevent 観点で試作する ESLint や Stylelint のルールと同じランタイムでテストできるため
- テストのフィクスチャは、判定に要るフィールドだけを持つレコードを手で書く。実際のログを削って使うとパスや会話の文面が残るので、生のログからは作らない

## 開発ロードマップ

最初のゴールは、Claude Code のセッションログから修正指示を拾い、lint 観点の提案を Markdown で出す流れを手元で1回通すこと（M2 の完了）。

マイルストーンごとの作業と進み具合は GitHub の issue で管理する。ここには各マイルストーンの狙いだけを書く。

| マイルストーン | 狙い | 状態 |
| --- | --- | --- |
| M0 準備 | リポジトリ、AGENTS.md、`arefine --help` が動く CLI とテスト環境 | 完了 |
| M1 入力 | Claude Code のセッションログから人間の発話と回答を取り出す（`arefine collect`） | 完了（#1） |
| M2 観点と出力 | 候補を observation にし、lint 観点で Markdown レポートを出す（`arefine run`） | #2 |
| M3 定期実行と判定 | launchd からの定期実行、lint 観点の判定記録 | #3 |
| M4 広げる | Codex 対応、自作ルールの試作、Issue / PR 出力 | #4 |

## 決めたこと

- CLI のコマンド名は `arefine`
- パッケージマネージャーは bun、テストは vitest、lint は oxlint、型チェックは tsc
- CLI はビルドせず、Node 24 以上で .ts をそのまま実行する。Node は node_modules 内の .ts を実行しないので、パッケージとして配布するときはビルドが必要になる
- データと設定は `~/.arefine/` に置く（「保存場所」を参照）
- normalize はルールベースで絞ってから LLM に渡す2段構え。1段目の結果は candidates.jsonl に置く（「処理の流れ」を参照）
- どのリポジトリでの会話か分からない発話は `_unknown/` にまとめ、減らす仕組みはいまは入れない（「保存場所」を参照）
- 外から読む JSON は zod で検証する。observation や refiner.yaml を外部の観点と共有するときに、`z.toJSONSchema` で形式を公開できるため
- AskUserQuestion への回答も候補に含める（「処理の流れ」を参照）
- 最初の観点は、再発防止の観点 `prevent`。ディレクトリは `refiners/prevent/`、config.yaml のキーも `prevent` にする。はじめはリンターで止める提案だけを出す `lint` として作ったが、ほとんどの提案が指示ファイルへの書き足しになったので、手段を選ぶ観点に広げて名前も改めた（「最初の観点：再発防止」を参照）
- LLM の呼び出し（normalize の2段目と観点の実行）には、ひとまず sonnet を使う。レポートの中身を見て変える
- 設定ファイル（config.yaml・refiner.yaml）は YAML で書く。手で直す設定なのでコメントを書けることを優先した。JSON はコメントを書けず、JSONC と TOML は YAML と同じく読み込みに依存が要るうえ、TOML は周りのツールで使う例が少ない。エディタの補完は、YAML でも `# yaml-language-server: $schema=…` で JSON Schema を指定すれば使える
- normalize の2段目は、候補を1件ずつ LLM に渡す。まとめて渡すと、一緒に並んだ候補によって observation になるかどうかが変わるため。費用は3〜4倍になる。呼び出しは順に行い、同時には呼ばない（「処理の流れ」を参照）
- 1回の実行で LLM に使う金額の上限は、既定で1ドル。config.yaml の `budget_usd` で変えられる（「設定」を参照）
- リポジトリが分からない候補（`_unknown/`）は、ユーザー単位の観点を有効にしたときだけ、ほかの処理のあとで normalize し、`scope` が `user` になったものだけを使う（「ユーザー単位の設定への提案」を参照）
- セルフレビューの取り込み（`arefine observe`）と、guidance ID を観点の判定に結びつける仕組みは消した。一度も使われないまま、observation に項目を足すたびに直す手間だけがかかっていたため。AGENTS.md のルールの `[G-001]` の番号は、人がルールを番号で指すのに使うので残す
- 定期実行の頻度は既定で1日1回。config.yaml の `schedule` で `weekly` にも変えられる（「定期実行」を参照）
- 定期実行の時刻は既定で 3:00。`schedule` を頻度と時刻の組に広げず、`schedule_time` という別のキーにする。`schedule: daily` だけの設定ファイルをそのまま読め、時刻を誤ったときのエラーにもキー名が出るため。weekly の曜日は月曜のままにし、選べるようにはしない。曜日を変えたいという必要がまだ出ていないため（「設定」を参照）
- 定期実行は launchd で行う。Label はほかの人に配る前提で、ほかのジョブと名前がぶつからない逆ドメインの形 `com.github.sena-m09.arefine.run` にする。plist は `~/Library/LaunchAgents/com.github.sena-m09.arefine.run.plist`、出力は `~/.arefine/logs/run.log` に置く。登録は利用者が `launchctl bootstrap` で行う（「定期実行」を参照）
- collect と run は `~/.arefine/run.lock` で同時に1つしか動かさない（「定期実行」を参照）
- 人がルールとして言い切った指示は、件数が `threshold` に届いていなくても prevent 観点が提案にする。言い切りかどうかは normalize で observation の `stated_as_rule` に残す（「最初の観点：再発防止」を参照）
- 言い切っていなくても、取り返しのつかない操作や情報の漏れにつながる指示は、件数が `threshold` に届いていなくても prevent 観点が提案にする。どの種類に当たるかは、normalize で observation の `risk_kind` に、3種類の一覧から選ばせて残す。架空の候補と手元の実際の候補をそれぞれ5回処理し直し、判定が揃うことを確かめた（「最初の観点：再発防止」を参照）
- 観点の件数は、中身が同じ指示の observation を実行をまたいで集めた「指示のまとまり」で数える（「指示のまとまり」を参照）
- 件数は observation の数で数え、セッションの数では数えない。レポートの根拠には、件数が何セッションにまたがるかを並べて載せる（「指示のまとまり」を参照）
- まとまりへの振り分けは、観点の実行とは別の sonnet の呼び出しで行う。手元の observation で測ると、別に呼べば言い換えの組 16 組をすべて同じまとまりに入れられた。観点の実行と同じ呼び出しで振り分けさせると、1回しか出ていない指示 40 件を「その他」の1つのまとまりに入れてしまった。haiku は sonnet より速くならず、出力の形を誤ることと、別の指示を1つにまとめすぎることがあった
- registry.json はコアが書く。まとまりと件数はコアが持ち、観点の判定は `state` として中身を読まずに預かる。観点は Read・Grep・Glob しか使えず、件数の足し算を LLM に任せるとずれるため（「観点の仕様と設定」を参照）
- 提案を取り入れた割合は、次の判定のときに、提案した仕組み（リンターのルール、hook、テスト、skill など）がファイルに入っているかで測る（「最初の観点：再発防止」を参照）
- 提案は、Claude Code のプラグインの SessionStart hook で、そのリポジトリで作業を始めるときに知らせる。どこまで読んだかはリポジトリごとの時刻1つで持ち、既読にするのは `arefine ack` だけ（「提案を知らせる」を参照）
- SessionStart hook はプラグインの中で単体で動く TypeScript にし、コアを読み込まない。プラグインは GitHub の marketplace から入れ、cache にコピーされて動くため。形のずれは、コアと hook が同じフィクスチャを使うテストで防ぐ（「提案を知らせる」を参照）
- `arefine` は PATH に入れて使う前提にし、知らせる文面に `arefine ack` をそのまま載せる
- 定期実行が失敗したときだけ、macOS の通知を `osascript` で出す。plist から sh 経由で起動して終了コードを見るので、Node が見つからない場合も拾える。本文は「失敗しました。ログ: …」だけ。有効な観点がないまま定期実行が動いたときは、定期実行のときだけ失敗とする（「定期実行」を参照）
- 候補に、発話の前後のやり取り・直前の AI の Bash のコマンド・動いていた skill / agent・読み込まれていた指示ファイルを持たせる。collect は新しく書き込まれたログを先頭から読み直し、最後の発話は次の発話が来るか 30 分たつまで候補にしない（「処理の流れ」「候補（candidate）の形式」を参照）
- 動いていた skill / agent は、observation にも `invocations` として写す。観点には、使い方を SKILL.md に書く観点ができるまで渡さない。渡すときは、観点ごとに出し分けずにすべての観点に渡す。ログから読める事実で観点に依存しないので、共通形式に入れても [G-002] に反しない。観点ごとに出し分けると、コアが観点の中身を知ることになる。skill は名前と一緒に置かれたフォルダを持たせる。名前だけでは、リポジトリの中の skill とユーザー単位の skill を見分けられないため
- 読み込まれていた指示ファイルは、パスと種別だけを候補に持たせ、observation には写さない。ログは一定期間で消え、あとから取り直せないので、使い道が固まる前から記録しておく
- normalize の2段目に、発話の前後のやり取りを渡す。前後のやり取りは、発話が何に向けたものかを知るためだけに使う。次の作業を頼んだだけの発話と、方針の提案への了承は拾わない（「処理の流れ」を参照）
- observation に、訂正が通ったか（`landed`）を持たせる。通ったかは人の次の発話までで決め、次の発話がない候補と AI の返答が空の候補はコードで `unknown` にする。通らなかった訂正も observation にし、件数に数える（「処理の流れ」「observation の形式」を参照）
- observation に、指示がどのリポジトリでも通用するか、そのリポジトリでだけ通用するか（`scope`）を持たせ、normalize で決める。リポジトリをまたいで件数を数えるときに、振り分けの前に要るため。手元の実際の候補 100 件では、observation になった 25 件のうち 21 件が `user` だった。手元で取り入れた提案 2 件は、もとになった発話 7 件のうち 6 件が `user` だった（「observation の形式」を参照）
- その作業のあいだだけの指示を `scope` で見分けて観点に渡さない形は、試したが採らなかった。試したのは、手元の実際の提案で、判定まで進んで取り入れなかった 4 件のうち 3 件がその作業だけの指示だったため。ところが、その 3 件のもとになった発話 7 件を 3 回ずつ判定すると、作業だけと判定したのは 21 回中 1 回だった。発話だけを読むと、そのリポジトリの決まりとしても読めるためと見ている。逆に、架空の候補では、取り返しのつかない操作を止める指示が作業だけと判定された。そのため、観点に渡る回が 99 回中 93 回から 85 回に減った
- まとまりを観点の判定に回す条件（件数・observation の印・判定し直す件数）は、観点の refiner.yaml の `judge` に書き、コアが当てる。毎日動かすと判定するまとまりがない日が多く、そのたびに観点を呼ぶと費用がかかるため。条件はどの観点でも件数と observation の印で書けるので、観点ごとの処理をコアに書くことにはならない（「観点ディレクトリの形」を参照）
- 「様子を見る指示」は、観点でなくコアがレポートに書き、まだ読んでいない提案の件数に数えない。数えると、判定がない日にもセッションの開始時に知らせることになり、知らせが読まれなくなるため（「最初の観点：再発防止」を参照）
- リポジトリ単位の設定は `~/.arefine/<owner>__<repo>/config.yaml` に置き、観点の有効化・設定値と自作観点だけを書ける。観点が1つも有効でないリポジトリは normalize しない（「設定」を参照）
- ほかのリポジトリの指示は、collect の時点でまとめ先の候補にして数える。normalize のあとで observation だけをまとめ先に移す形にすると、判定の進み具合とまとまりが元のリポジトリとまとめ先に分かれるため（「設定」を参照）
- normalize を複数回流して多数決を取ることはしない（#23）。1件ずつ渡しても判定が回によって変わる候補は残るが、拾いすぎた発話はたいてい件数 1 のまとまりに入って判定に回らず、誤りが提案まで届くことは少ない。費用が3倍になるのに見合わない
- 言い切り（`stated_as_rule`）と取り返しのつかない操作の印（`risk_kind`）の判定は、これ以上調整しない（#24）。後段で使っているのは印があるかだけで、`risk_kind` の種類の区別は提案の文面に出るだけのため。「毎回」を言い切りと読む例や、本番の環境変数を書き換える操作が `outbound` と `data-loss` のどちらになるかは、そのままにする
- 提案を PR と issue にするとき、出す先のリポジトリは、観点が返した書き換えるファイルの場所からコアが決める。観点の答えは実行ごとに揺れ、置き場を自由な文で書くこともあるので、そのまま出す先に使うと、出してはいけないリポジトリに出るおそれがある。出す先は既定で出さず、リポジトリごとに `publish` で有効にする（「提案を PR と issue にする」を参照）
- 承認や自動の動きにかかわるファイル（settings・hook・CI）を書き換える提案と、取り返しのつかない操作についての指示を含む提案は、観点が PR と答えても issue にする。PR にしてよいのは、指示ファイル・rule・skill・リンターの設定・テストを書き換える提案だけと決めていて、観点の判定の揺れでこの線を越えないよう、コアがファイルの場所でも確かめる
- 確認なしで PR を作ってよいと書くような、承認を省く方向の提案は、取り返しのつかない操作の印が付かないことが多い。観点に `loosens_approval` を返させ、付いた提案は issue にする
- 提案は、定期実行で確認を挟まずに PR か issue として出す。取り入れるかは、利用者が PR をマージするか、閉じる形で決める。上限は、aRefine が出して開いたままの issue と PR を1つのリポジトリにつき 10 件までとすることだけにし、1回の実行で出す数には設けない
- 本文に手元のパス、ほかのリポジトリの名前、発話がそのまま入った提案は、注意を出すだけにせず出さない。aRefine は公開リポジトリにも出しうるので、出したあとで消しても残るため
- aRefine の PR は Draft にしない。Draft はまだレビューを頼めない状態を表すが、aRefine の PR は、出した時点でマージするか閉じるかを決めてもらうものなので
- PR の書き換えは、利用者のチェックアウトでなく、aRefine 専用の clone で行う。利用者の作業中の変更やブランチに触れず、git worktree のように利用者の `.git` に記録を足すこともしないため。書き換えた差分が出してよい形でなければ、PR にせず同じ提案を issue として出す。提案の本文は検査を通っているので、人が読んで手で取り入れられる
- 書き換えても差分が出なかった提案は、出さないと記録して判断し直さない。次の実行で試し直すと、そのたびに LLM に払うため
- PR の書き換えは、claude に書き込ませず、書き換えの中身を答えさせてコアが当てる。Claude Code は `.claude/` の下への書き込みを、許可の規則で明示的に許しても、編集を自動で受け入れる設定にしても止めるので（2.1.339 で確かめた）、rule と skill という PR の主な対象を書けなかった。書き込みの範囲を規則で絞る必要もなくなり、提案の `files` の外に書かないことはコアが確かめる
- 取り入れなかった（マージせずに閉じた、not planned で閉じた）まとまりは、判定し直さない。その作業のあいだだけの指示は発話から見分けられないので、閉じた記録を、提案し直さないための印にする
- どのリポジトリでも通用する指示（`scope` が `user`）は、リポジトリのまとまりでなく、`~/.arefine/_user/` のユーザー単位のまとまりで数え、ユーザー単位の設定に提案する。手元の observation では `user` が半分を超えていたが、同じ指示がリポジトリをまたいで 3 回出たものは 1 つだけで、またいだ回数だけで数えると提案がほとんど出ないため。`threshold` は 2 から始める。`scope` の揺れで特定のリポジトリの決まりが混じることは、観点にリポジトリの一覧を渡して置き場を選ばせることで扱う（「ユーザー単位の設定への提案」を参照）
- ユーザー単位の設定への提案の出し先は、`_user/config.yaml` の `checkout` に書いた、ユーザー単位の設定を管理しているリポジトリにする。`~/.claude/CLAUDE.md` などのリンク先をたどって決めることはしない。リンクで管理していない人もいるうえ、インストールの手順が書き出すファイルはリンクをたどっても元のファイルに着かないため
- ユーザー単位の設定への提案は、SessionStart の hook がどのフォルダで作業を始めたときにも知らせ、`arefine ack --user` で既読にする（「提案を知らせる」を参照）
- 観点の状態は SQLite にせず JSON のままにする。observation は年に数千行、registry.json は指示の数だけと量が小さく、検索の速さは問題にならない。手で読めて grep でき、観点ごとの状態をリポジトリのフォルダに持つ作りとも合う。難しいのは検索の速さではなく、新しい指示が前のどの指示と同じかを決めることで、SQLite にしても解決しない。複数リポジトリの横断集計、埋め込みを使った検索、ファイルが数十 MB になったときに見直す

## 未決事項

該当するマイルストーンまでに決める。

- 完了ゲート menou を aRefine に入れるか、別リポジトリにするか
- 既定の観点のうち、スキル改善とコンテキストの入れ方の中身
- 指示のまとまりへの振り分けを誤ったときに直す手段。いまは registry.json を手で直す
- 承認を省いてよいという指示に `outbound` が付くことが、手元の実際の候補で2件あった。この指示に反しても外には何も出ないので、印は誤り。印で1件から判定に回るが、観点がすでにある仕組みを読んで提案にしないことが多い
- AI の進め方を問い返す形で指摘した発話を、拾えるようにするか。守ってほしい方針が発話に書かれていないので、いまは前後のやり取りがあっても多くが拾われない（「処理の流れ」を参照）
- 候補に付ける前後のやり取りの長さ（700 字・700 字・300 字）、Bash のコマンドの件数と長さ（3 件・500 字）、`recent` の件数（6 件）、最後の発話を待つ時間（30 分）は、測らずに置いた仮の値。#28 の測定で取りこぼした候補を読んだ範囲では、前後の長さが足りなかったことによる外れはなかったので、仮の値のまま置いている
- slash command で skill を起動したログの形は、2.1.319 以前の実例でしか確かめていない。2.1.33x のログには実例がなく、形が変わっていれば、slash command で起動した skill を記録し損ねる
- compact のあとも、paths 付きの rule が読み込まれたままになるかは確かめていない。いまは compact より前に読み込まれたものを `instructions` に数えないので、残っていれば記録から漏れる
- normalize の呼び出しを同時に行うか。たまった候補を初めて処理するときは、1ドル分に 15〜22 分かかる。待ち時間が問題になったら見直す
- 取り返しのつかない操作を止める指示を、AGENTS.md やリンターでなく、Claude Code の permissions や git の hook で止める提案にするか
- その作業のあいだだけの指示が、提案まで進むのをどう止めるか。発話からは見分けられなかった（「決めたこと」を参照）。いまは、取り入れずに閉じた issue と PR のまとまりを判定し直さないことで、同じ提案が繰り返し出るのだけを止めている。閉じられた記録がたまったら、提案の前に止められないかを見直す
- PR にしようとして、書き換えても差分が出なかった提案と、もう取り入れてあると claude が答えた提案を、issue にもせず出さないままにするか。issue にすると、すでに取り入れてある指示まで出てしまうので、いまは出さない。claude が `already` と `conflict` を取り違えると、当てられなかった提案が出ないままになる
- PR の push か作成に失敗すると、次の実行で書き換えからやり直し、LLM にもう一度払う。手元の実際の提案では 1 回あたり数セントだったので、失敗した書き換えを残す仕組みは入れていない。ずっと続く失敗のうち、push の権限が無いことだけは書き換えの前に確かめる
- PR の足した行の検査は、書き換えた行を丸ごと足した行として見る。もとからその行にあった、ほかのリポジトリの名前やパスでも、書き換えると見つけて issue に切り替える。安全な側に倒れるが、手元の実際の提案では、ほかのリポジトリの名前がもとから書いてある行を書き換える提案があった。そういう提案は PR にならない
- 本文に発話がそのまま入ったかの判定の値（20 字・5 字・12 字）。手元の提案 8 件で試すと、英数字と記号だけの部分も比べていたときは、発話に貼り付けたパスとの一致で 1 件を誤って止めた。いまの値では誤って止めたものも見逃したものもなかったが、8 件しか試していない。観点が発話を少し言い換えて写した本文は見逃す
- `scope` が `user` の指示をユーザー単位の設定に提案する形は、利用者の選び方と合わないことがある。手元で取り入れた提案 2 件は、どちらも `user` が多いまとまりだったが、利用者はどちらもまとめ先のリポジトリのファイル（CLAUDE.md と skill）に置いた。2 件しかないので、採否の記録がたまってから見直す
- ユーザー単位の `threshold` を 2 から動かすか。手元のデータで試すと、`user` の observation 40 件は 34 のまとまりになり、件数 2 以上は 5 つだった。提案は件数でなく、言い切りと取り返しのつかない操作の印から出た。採否の記録がたまってから見直す
- 1 つのセッションの中だけで `threshold` に届いたまとまりの扱い。手元では 3 つのうち 1 つの提案を取り入れ、2 つはその作業だけの指示として取り入れなかった。1 つのセッションの中だけのまとまりの `threshold` を上げるかは、採否の記録がたまってから決める
- `scope` の判定は、同じ中身の指示でも分かれることがある。手元の実際の候補では、ブランチを切る元の決め方という同じ指示が、1 件は `user`、もう 1 件は `project` になった
- prevent 観点が選ぶ手段は、同じ observation でも実行ごとに分かれる。手元の 10 件のまとまりを、判定を消して 2 回ずつ判定し直すと、手段が揃ったのは 5〜8 件だった。揺れをどう減らすかは決めていない。次の 3 つを試したが、どれも揃うようにはならなかった。2 回ずつの比較では、足す前との差を回ごとの揺れと見分けられず、文面の効果を測るにはもっと回数を重ねる必要がある。1 回の判定には $0.2〜0.4 ほどかかった
  - すでにある仕組みで止まっているかを、同じ操作を見ているか・指示の対象をすべて覆っているか・指示の条件と承認者まで合っているか、の 3 つの問いに分ける
  - 段 1〜3 を選ぶ条件に、指示に例外がないこと・正しいコードや操作まで止めないこと・いまある違反を直してから入れられることを足す
  - 段ごとの答えを `state` に残させる。残させると、指示ファイルに書いてあるだけの指示を `already-enforced` にする判定が増えた
