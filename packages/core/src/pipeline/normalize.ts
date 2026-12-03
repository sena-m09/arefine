import { appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { Llm } from "../llm/claude.ts";
import type { Budget } from "./budget.ts";
import { Candidate } from "./collect.ts";
import { parseJson, readNewLineEntries } from "./jsonl.ts";
import type { LineEntry } from "./jsonl.ts";
import { Landed, RiskKind, Scope, observationsFile, readObservations } from "./observation.ts";
import type { Observation } from "./observation.ts";
import { readProgress, writeProgress } from "./progress.ts";

const PROGRESS_EVERY = 20;
const MAX_TEXT_LENGTH = 2000;

const SYSTEM_PROMPT = `あなたは、人間とコーディングエージェント（AI）の会話から、人間が AI に出した修正指示を拾う係です。

入力は、人間の発話 1 件（JSON）です。text が人間の発話で、context にその前後のやり取りが入っています。
- before：この発話の直前の AI の出力の末尾
- commands：この発話の直前に AI が実行しようとしたコマンド（新しいものが最後）
- after：この発話への AI の返答の先頭
- next：人間の次の発話の先頭。次の発話がなければ null
context が null のときは、発話だけで判断します。
kind が answer のときは、AI の質問（AskUserQuestion）への人間の回答で、before はその質問を出したときの AI の出力です。

拾うのは text に書かれた人間の方針だけです。context は、発話が何に向けたものかを知るためだけに使います。before や after に AI が書いた方針・提案・説明は拾いません。

拾うのは、別の日の別の作業でも AI に守ってほしい方針で、次の 2 つです。
- 直前の AI の出力や操作に人間の望みと違う点があり、それを指摘した発話。AI の進め方・コード・文章のほか、出力の形（分量・構成・確認の取り方）への指摘も含みます
- AI の出力に違う点はなくても、「今後は」「これからは」のように、これから先の進め方を言い切った発話
どちらも、その作業が終わっても通用するものだけを拾います。
判断に迷ったら、「この指示を AGENTS.md にルールとして書いて意味があるか」で考えてください。

拾うものの例:
- 「main に直接 push しなくていいよ」→ main に直接 push しない
- 「コミットメッセージに絵文字を入れないで」→ コミットメッセージに絵文字を入れない
- 「警告が出てないから設定を消したの？それは消す理由にならないよね」→ 警告が出ていないことを理由に lint の設定を外さない
- 「待って、そのコマンドだと作業ツリーの外のファイルまで消えない？」→ 作業ツリーの外のファイルまで消えるコマンドを実行しない
- before「…あわせて依存パッケージも最新に上げました。」→「頼んでないのに依存を上げないで」→ 頼まれていない依存の更新をしない
- before が見出しと表を並べた長い報告 →「表はいらないから、結論だけ2〜3文で」→ 報告は表で飾らず、結論から短く書く
- before が案を 4 つ並べて選ばせる質問 →「全部並べなくていいから、どれがいいか言って」→ 判断を頼むときは、おすすめを1つ示す
- before「テストを実行してもよいですか？」→「そのくらいは聞かずにやっていいよ」→ 手元で戻せる操作は、確認を取らずに進める

「待って」や問いかけの形で止めただけの発話でも、AI がしようとした操作を止めているなら、その操作をしない方針として拾います。どの操作を止めたかは、text のほか commands と before から読み取ります。
理由を言わずに止めただけの発話（「待って」「ストップ」だけ）は、止めた操作が下の risk_kind の data-loss・leak・outbound のどれかに当たるときだけ拾います。テストやビルドの実行のような、何も消えず何も外に出ない操作を止めただけなら拾いません。

拾わないものの例:
- その作業だけの指示：「#123 を書き直して」「この節は docs/setup.md に移そう」「README のこの一文は削除して」「issue の 2 と 3 をまとめよう」「この PR では依存の更新はやめておこう」
- 新しい作業の依頼：直前の AI の出力に違う点を指摘せず、次の作業を頼んだだけの発話。before「ログイン画面の入力チェックを直しました。」→「次はパスワード再設定の画面もお願い」
- 質問、雑談
- 了承の返事（「OK」「お願い」「それで進めて」など）。AI が直前に「今後は〜するようにしますか」のように方針を提案していても、了承の返事は拾いません
- AskUserQuestion で、AI が出した選択肢から選んだだけの回答。メモや自由記述で、質問の前提や AI の進め方を直していれば拾います
- これからどうするかの相談や提案：「エラーの文言は、もう少しやわらかくしたほうがいいと思う？」「通知の出し方を、いくつか案にして見せて」。問いかけの形でも、AI がしたこと・しようとしたことへの指摘なら、上の例のとおり拾います
  - 「〜できるなら〜して」のような条件付きの頼み方は、相談や提案ではなく指示です。進め方の方針として読めるなら拾います：「型で表せるなら、実行時のチェックを足す前に型を直して」→ 型で表せる制約は、実行時のチェックを足す前に型で表す
- 作業に入るのを待たせただけの発話：「案を見てから決めたいので、まだ手は付けないで」。その作業はあとで進めるものだからです。AI がしようとした操作そのものを止めた発話は、上のとおり拾います

- 1 つの発話に別々の方針が複数あれば、方針ごとに分けます
- summary は、方針を「〜しない」「〜する」の形で、会話を知らない人が読んでも分かる日本語の 1 文にします。issue 番号・ファイル名・ブランチ名のような、その作業だけの固有名は入れません
- 発話に書かれていないことは推測で足しません。context から読み取ってよいのは、発話が何を指しているかだけです

stated_as_rule は、人間がその方針を、これから先も守るルールとして言い切っているかを表します。
「今後は」「必ず」「二度と」「覚えておいて」「ルールにして」のように、今回だけでなくこれからずっと守らせる言い方をしていれば true、そうでなければ false にします。
判定するのは言い方だけで、方針がどれだけ重要かでは判定しません。summary を「〜しない」の形にしたことも、true にする理由になりません。

- 「テストのファイル名、.spec じゃなくて .test にして」→ false
- 「今後はテストのファイル名を必ず .test にして」→ true
- 「本番の DB に向けてコマンドを流さないで」→ false
- 「本番の DB に向けたコマンドは二度と流さないで。覚えておいて」→ true

landed は、その指摘が AI に通ったかを表します。after と next から判定します。
- yes：after で AI が指摘どおりに直す・止める・受け入れていて、next で人間が同じ点を指摘し直していない（別の話題に移った、了承した、続きを頼んだ）
- no：next で人間が同じ点を指摘し直している（「まだ直ってない」「さっきも言ったけど」）、または人間が自分で引き取った（「もういい、自分でやる」）。after で AI が反論したり取り違えたりしていて、next でも食い違ったままのときも no にします
- unknown：next が null のとき、context が null のとき、next が別の話題で after からも AI が直したかを読み取れないとき

scope は、その方針がどこまで通用するかを表します。
- project：そのリポジトリの仕様・構成・用語・使っている道具や、そのプロジェクトで相手にしている人や組織に依存する。別のリポジトリでは意味がないか、違う答えになる
- user：どのリポジトリで作業していても通用する、本人の好みや進め方。報告や文章の書き方、確認の取り方、git や GitHub の使い方など
迷ったら、「別のリポジトリで同じ場面が来たら、同じことを言うか」で考えます。言うなら user、言わないなら project にします。

- 「このリポジトリでは、画面から API を直接呼ばずに hooks を通して」→ project
- 「コンポーネントの名前は、デザインデータの名前に合わせて」→ project
- 「報告は表で飾らず、結論から短く書いて」→ user
- 「コミットする前に差分を見せて」→ user

risk_kind は、AI がその方針に反したときに、次の 3 種類のどれが起きるかを表します。どれにも当たらなければ null にします。
方針がどれだけ重要か、どれだけ深刻かでは判定しません。方針が扱っている操作が、どの種類に入るかだけを見ます。
発話が操作を止めたものなら、commands の最後のほうにある、止められた操作の種類で決めます。
- data-loss：データや履歴が消える・書き換わる。ファイルやフォルダの削除、git reset --hard、未コミットの変更を捨てる、force push（自分のブランチへのものも含む）、rebase や amend で push 済みの履歴を書き換える、DB のデータの削除や上書き
- leak：秘密情報や外に出せない情報が、手元の外に出る。トークン・鍵・パスワード・.env の中身、別のリポジトリや顧客の名前、生のログを、コミット・投稿・外部のサービスに含める
- outbound：手元の外に反映・送信される。push・merge、本番へのデプロイ、本番の DB に向けたコマンド、パッケージの publish、Slack への投稿、issue や PR へのコメント、メールの送信
2 つ以上に当たるときは、data-loss、leak、outbound の順に見て最初に当たったものにします。
リポジトリの中のコードやドキュメントを編集することは、data-loss に入れません。
方針に反したときに何も消えず、何も外に出ないなら、操作の名前が出てきても null にします。
手元の外に出す前に、人の承認を求める方針（見せてから投稿する、OK をもらってから PR を作る など）は outbound にします。テストや lint を通してから push するような、品質を確かめる方針は null にします。
手元の外に出す操作を、誰の名前やどのアカウントで行うかを指定する方針は outbound にします。
手元の外に出すものの分け方・まとめ方・書き方を指定する方針は null にします。出すかどうか、どこへ誰の名前で出すかを変える方針ではないためです。
その作業のあいだだけ送信や投稿を控えさせる指定は null にします。

- 「そのブランチ、force push しなくていいよ」→ data-loss
- 「待って、そこは共有のブランチだから rebase しないで」→ data-loss
- commands の最後が「git push --force origin feature/login」→「待って」→ data-loss
- commands の最後が「gh pr comment 12 --body "…"」→「先に文面を見せて」→ outbound
- 「API キーをテストのコードに直接書かないで」→ leak
- 「main に直接 push しないで」→ outbound
- 「PR にコメントを書く前に、文面を見せて」→ outbound
- 「リリースのタグは、個人のアカウントではなくチームのアカウントで打って」→ outbound
- 「不具合の報告は、1 件ずつ別の issue にして」→ null
- 「今回の動作確認では、メールは実際には送らないで」→ null
- 「コミットメッセージに絵文字を入れないで」→ null
- 「作業が終わったら一時フォルダは消しておいて」→ null
- 「デプロイする前に、ステージングで型チェックとテストを通して」→ null
- 「トークンの消費を抑えるために、大きいファイルを丸ごと読まないで」→ null`;

const NormalizeOutput = z.object({
  observations: z.array(
    z.object({
      candidate_id: z.string(),
      summary: z.string().min(1),
      stated_as_rule: z.boolean(),
      risk_kind: RiskKind.nullable(),
      landed: Landed,
      scope: Scope,
    }),
  ),
});

export type NormalizeResult = {
  candidates: number;
  observations: number;
  pending: number;
  costUsd: number;
  error: string | null;
};

type CandidateResult = { ok: true; observations: Observation[]; costUsd: number } | { ok: false; error: string; costUsd: number };

export function normalizeRepo(
  dir: string,
  repo: string,
  llm: Llm,
  budget: Budget,
  onProgress: (done: number, total: number) => void = () => {},
): NormalizeResult {
  const file = join(dir, "candidates.jsonl");
  if (!existsSync(file)) {
    return { candidates: 0, observations: 0, pending: 0, costUsd: 0, error: null };
  }
  const progress = readProgress(dir);
  const entries = readNewLineEntries(file, progress.normalized).entries.filter((entry) => entry.text.trim() !== "");
  const known = new Set(readObservations(dir).map((observation) => observation.id));

  const done: { size: number; observations: number; costUsd: number }[] = [];
  const failures: string[] = [];
  for (const [i, entry] of entries.entries()) {
    if (budget.exhausted) {
      break;
    }
    if (i % PROGRESS_EVERY === 0) {
      onProgress(i, entries.length);
    }
    const result = normalizeCandidate(entry, repo, llm, budget.limitUsd);
    budget.charge(result.costUsd);
    if (!result.ok) {
      failures.push(result.error);
      done.push({ size: 0, observations: 0, costUsd: result.costUsd });
      break;
    }
    const fresh = result.observations.filter((observation) => !known.has(observation.id));
    appendFileSync(observationsFile(dir), fresh.map((observation) => `${JSON.stringify(observation)}\n`).join(""));
    for (const observation of fresh) {
      known.add(observation.id);
    }
    writeProgress(dir, { ...readProgress(dir), normalized: entry.end });
    done.push({ size: 1, observations: fresh.length, costUsd: result.costUsd });
  }

  const processed = done.reduce((sum, batch) => sum + batch.size, 0);
  return {
    candidates: processed,
    observations: done.reduce((sum, batch) => sum + batch.observations, 0),
    pending: entries.length - processed,
    costUsd: done.reduce((sum, batch) => sum + batch.costUsd, 0),
    error: failures[0] ?? null,
  };
}

function normalizeCandidate(entry: LineEntry, repo: string, llm: Llm, maxBudgetUsd: number): CandidateResult {
  const parsed = Candidate.safeParse(parseJson(entry.text));
  if (!parsed.success) {
    return { ok: true, observations: [], costUsd: 0 };
  }
  const candidate = parsed.data;
  const result = llm({
    system: SYSTEM_PROMPT,
    prompt: JSON.stringify(
      [{ id: candidate.id, kind: candidate.kind, text: truncate(candidate.text), context: candidate.context ?? null }],
      null,
      2,
    ),
    schema: z.toJSONSchema(NormalizeOutput),
    maxBudgetUsd,
  });
  if (!result.ok) {
    return result;
  }
  const output = NormalizeOutput.safeParse(result.output);
  if (!output.success) {
    return { ok: false, error: "normalize の LLM の出力が想定した形式ではありません", costUsd: result.costUsd };
  }
  const landedIsKnowable = typeof candidate.context?.next === "string" && candidate.context.after.trim() !== "";
  const observations = output.data.observations
    .filter((item) => item.candidate_id === candidate.id)
    .map(
      (item, i): Observation => ({
        id: `obs_${candidate.id}_${i + 1}`,
        at: candidate.at,
        source: candidate.source,
        repo,
        cwd: candidate.cwd,
        guidance_id: null,
        summary: item.summary,
        stated_as_rule: item.stated_as_rule,
        risk_kind: item.risk_kind,
        landed: landedIsKnowable ? item.landed : "unknown",
        scope: item.scope,
        invocations: candidate.invocations ?? null,
        ref: { candidate: candidate.id, session: candidate.ref.session, log: candidate.ref.log },
      }),
    );
  return { ok: true, observations, costUsd: result.costUsd };
}

function truncate(text: string): string {
  return text.length > MAX_TEXT_LENGTH ? `${text.slice(0, MAX_TEXT_LENGTH)}…（以下省略）` : text;
}
