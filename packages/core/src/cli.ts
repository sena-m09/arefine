#!/usr/bin/env node
import { parseArgs } from "node:util";
import { configFile, loadConfig } from "./config/config.ts";
import { arefineHome, repoDir } from "./config/paths.ts";
import { ghGitHub } from "./github/gh.ts";
import { claudeLlm } from "./llm/claude.ts";
import { Budget } from "./pipeline/budget.ts";
import { collect } from "./pipeline/collect.ts";
import type { CollectSummary } from "./pipeline/collect.ts";
import { withLock } from "./pipeline/lock.ts";
import { planPublish, publish, syncPublished } from "./pipeline/publish.ts";
import type { PublishSection, PublishSummary } from "./pipeline/publish.ts";
import type { Locked } from "./pipeline/lock.ts";
import { resolveRepo } from "./pipeline/repo.ts";
import { run } from "./pipeline/run.ts";
import type { RunProgress, RunSummary } from "./pipeline/run.ts";
import { markRead } from "./pipeline/unread.ts";
import { USER_LABEL, beforeParticle, userDir } from "./pipeline/user.ts";
import { LABEL, writePlist } from "./schedule/launchd.ts";

const USAGE = `arefine - コーディングエージェントのセッションログから人間の指摘を拾い、改善提案を出す

使い方:
  arefine <command> [options]

コマンド:
  collect        セッションログの新しい分から人間の発話を取り出し、候補として保存する
  run            collect のあと、候補から修正指示を拾い、有効な観点の提案をレポートにまとめ、publish を有効にしたリポジトリに Draft PR か issue として出す
  publish        観点の提案のうち、まだ出していないものを、publish を有効にしたリポジトリに Draft PR か issue として出す
  schedule       run を launchd から定期実行するための plist を書き出し、登録と解除の手順を表示する
  ack            いまいるリポジトリの提案を、すべて読んだことにする。セッションの開始時に知らせなくなる

オプション:
  --repo <owner/name>  run で処理するリポジトリ、publish で出すリポジトリ、ack で読んだことにするリポジトリを1つに絞る。git remote の origin と同じ名前で指定する
  --user               ack で、リポジトリの提案でなく、ユーザー単位の設定への提案を読んだことにする
  --dry-run            publish で、PR も issue も作らずに、出すものと出さない理由を表示するだけにする
  -h, --help           この使い方を表示する
`;

const { values, positionals } = parseArgs({
  options: {
    help: { type: "boolean", short: "h" },
    repo: { type: "string" },
    user: { type: "boolean" },
    scheduled: { type: "boolean" },
    "dry-run": { type: "boolean" },
  },
  allowPositionals: true,
  strict: false,
});

const [command] = positionals;
const repo = typeof values.repo === "string" ? values.repo : undefined;
const home = arefineHome(process.env);

main();

function main(): void {
  if (values.help || command === undefined) {
    process.stdout.write(USAGE);
    return;
  }
  if ((command === "run" || command === "ack" || command === "publish") && values.repo !== undefined && typeof values.repo !== "string") {
    process.stderr.write("--repo には owner/name の形でリポジトリを指定してください。\n");
    process.exitCode = 1;
    return;
  }
  switch (command) {
    case "collect":
      guard(() => exclusive(() => printCollected(collect(process.env))));
      return;
    case "run":
      guard(() =>
        exclusive(() =>
          printRun(
            run(process.env, {
              llm: claudeLlm,
              github: ghGitHub,
              now: new Date(),
              onProgress: printProgress,
              ...(repo === undefined ? {} : { repo }),
            }),
            values.scheduled === true,
          ),
        ),
      );
      return;
    case "publish":
      guard(() => (values["dry-run"] === true ? printPublish(planPublish(process.env, repo === undefined ? {} : { repo })) : exclusive(publishPending)));
      return;
    case "schedule":
      guard(() => printSchedule());
      return;
    case "ack":
      guard(() => (values.user === true ? printUserAck() : printAck(repo ?? resolveRepo(process.cwd()))));
      return;
    default:
      process.stderr.write(`不明なコマンドです: ${command}\n使えるコマンドは arefine --help で確認してください。\n`);
      process.exitCode = 1;
  }
}

function publishPending(): void {
  const errors = syncPublished(process.env, ghGitHub);
  const budget = new Budget(loadConfig(home).budget_usd);
  const outcomes = publish(process.env, ghGitHub, { llm: claudeLlm, budget }, new Date(), repo === undefined ? {} : { repo });
  if (outcomes.length === 0 && errors.length === 0) {
    process.stdout.write("まだ出していない提案はありません。\n");
  }
  printPublished({ outcomes, errors });
}

function guard(action: () => void): void {
  try {
    action();
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}

function exclusive(action: () => void): void {
  const locked: Locked<void> = withLock(home, action);
  if (!locked.ok) {
    process.stdout.write(
      `別の arefine${locked.holder === null ? "" : `（pid ${locked.holder}）`}が動いているため、何もせずに終わります。\n終わってからもう一度実行してください。動いていないのにこの表示が続くなら、${locked.file} を削除してください。\n`,
    );
  }
}

function printPublish(sections: PublishSection[]): void {
  if (sections.length === 0) {
    process.stdout.write("出す候補の提案はまだありません。提案は、観点が次に判定したときから記録します。\n");
    return;
  }
  for (const { repo, items } of sections) {
    process.stdout.write(`${beforeParticle(repo)}の提案\n\n`);
    for (const item of items) {
      const groups = item.groups.length === 0 ? "" : `（${item.groups.join("・")}）`;
      const kind = item.kind === "pr" ? "Draft PR" : "issue";
      const lines = [
        `・${item.title}${groups}`,
        ...(item.skip === null
          ? [
              `  ${kind} を ${item.target ?? ""} に、アカウント ${item.account ?? ""} で出します。`,
              `  書き換えるファイル: ${item.files.join("、")}`,
              ...item.notes.map((note) => `  ${note}`),
              "  本文:",
              ...item.body.split("\n").map((line) => `    ${line}`),
            ]
          : [`  出しません: ${item.skip}`]),
        "",
      ];
      process.stdout.write(`${lines.join("\n")}\n`);
    }
  }
  process.stdout.write("試し実行なので、PR も issue も作っていません。\n");
}

function printPublished({ outcomes, errors }: PublishSummary): void {
  for (const outcome of outcomes) {
    switch (outcome.result) {
      case "created":
        process.stdout.write(
          `${outcome.target} に ${outcome.kind === "pr" ? "Draft PR" : "issue"} を出しました: ${outcome.url}（${outcome.item.title}）\n${outcome.note === null ? "" : `  ${outcome.note}\n`}`,
        );
        break;
      case "skipped":
        process.stdout.write(`「${outcome.item.title}」は出しません。${outcome.reason}\n`);
        break;
      case "failed":
        process.stderr.write(`「${outcome.item.title}」を出せませんでした: ${outcome.error}\n次の実行でやり直します。\n`);
        process.exitCode = 1;
        break;
      case "waiting":
        break;
    }
  }
  const waiting = outcomes.filter((outcome) => outcome.result === "waiting").length;
  if (waiting > 0) {
    process.stdout.write(`まだ出していない提案が ${waiting} 件あります。理由は arefine publish --dry-run で確かめられます。\n`);
  }
  for (const error of errors) {
    process.stderr.write(`${error}\n次の実行でやり直します。\n`);
    process.exitCode = 1;
  }
}

function printSchedule(): void {
  const { schedule, schedule_time: time } = loadConfig(home);
  const { plist, log } = writePlist(process.env, home, schedule, time);
  const clock = `${time.hour}:${String(time.minute).padStart(2, "0")}`;
  const when = `${schedule === "daily" ? "毎日" : "毎週月曜"} ${clock}`;
  process.stdout.write(`定期実行の設定を書き出しました: ${plist}
頻度: ${when}（config.yaml の schedule: ${schedule}, schedule_time: "${clock}"）。スリープ中だった分は、起きたときに1回だけ動きます。
ログ: ${log}

登録するには:
  launchctl bootstrap gui/$(id -u) "${plist}"
やめるには:
  launchctl bootout gui/$(id -u)/${LABEL}
  rm "${plist}"

頻度や時刻を変えたときや Node を入れ替えたときは、arefine schedule をもう一度実行し、bootout してから bootstrap し直してください。
`);
}

function printCollected({ logs, candidates, moved, unreadable }: CollectSummary): void {
  process.stdout.write(`${logs} 件のセッションログから ${candidates} 件の発話を取り出しました。\n`);
  if (moved > 0) {
    process.stdout.write(`include_repos に書いたリポジトリで以前に取り出した発話 ${moved} 件を、まとめ先に書き写しました。\n`);
  }
  if (unreadable > 0) {
    process.stderr.write(
      `人間の発話のうち ${unreadable} 件は形式を読めず、取り出していません。\nClaude Code のログ形式が変わった可能性があります。sources/claude-code.ts のスキーマを確認してください。\n`,
    );
  }
}

function printProgress(progress: RunProgress): void {
  const message =
    progress.phase === "collect"
      ? "セッションログを読んでいます…"
      : progress.phase === "normalize"
        ? `${progress.repo}: 発話から修正指示を拾っています（${progress.done}/${progress.total} 件済み）`
        : `${progress.repo}: 観点 ${progress.refiner} に修正指示 ${progress.observations} 件を渡して、提案を待っています（数分かかることがあります）`;
  process.stderr.write(`${message}\n`);
}

function printAck(repo: string | null): void {
  if (repo === null) {
    process.stderr.write(
      "このフォルダのリポジトリが分かりません。git remote の origin があるフォルダで実行するか、--repo owner/name で指定してください。\n",
    );
    process.exitCode = 1;
    return;
  }
  const { proposals } = markRead(repoDir(home, repo));
  process.stdout.write(
    proposals === 0
      ? `${repo} にまだ読んでいない提案はありません。\n`
      : `${repo} の提案 ${proposals} 件を読んだことにしました。\n`,
  );
}

function printUserAck(): void {
  const { proposals } = markRead(userDir(home));
  process.stdout.write(
    proposals === 0
      ? `${USER_LABEL}への提案で、まだ読んでいないものはありません。\n`
      : `${USER_LABEL}への提案 ${proposals} 件を読んだことにしました。\n`,
  );
}

function printRun(summary: RunSummary, scheduled: boolean): void {
  printCollected(summary.collected);
  if (summary.repoNotFound !== null) {
    const { requested, known } = summary.repoNotFound;
    process.stderr.write(
      `${requested} での会話が見つかりません。git remote の origin と同じ owner/name で指定してください。\n会話が見つかっているリポジトリ:\n${known.map((name) => `  ${name}`).join("\n")}\n`,
    );
    process.exitCode = 1;
    return;
  }
  for (const { name, renamedTo } of summary.missing) {
    process.stderr.write(
      renamedTo === null
        ? `config.yaml で有効にした観点 ${name} が見つかりません。名前と custom_refiners を確認してください。\n`
        : `観点 ${name} は ${renamedTo} に名前が変わりました。config.yaml の ${name} を ${renamedTo} に書き換えてください。\n`,
    );
  }
  if (summary.refiners.length === 0) {
    process.stdout.write(
      `有効な観点がないため、ここで止めました。\n${configFile(home)} で観点を有効にしてください（例: refiners: { prevent: { enabled: true } }）。\n一部のリポジトリでだけ有効にするなら、${configFile(repoDir(home, "<owner>/<name>"))} に書きます。\n`,
    );
    if (scheduled) {
      process.stderr.write("定期実行で何もできなかったため、失敗として終わります。観点を有効にするか、定期実行をやめてください。\n");
      process.exitCode = 1;
    }
    return;
  }

  for (const { repo, normalize, dispatch, report } of summary.repos) {
    if (normalize.candidates > 0) {
      process.stdout.write(`${repo}: ${normalize.candidates} 件の発話から ${normalize.observations} 件の修正指示を拾いました。\n`);
    }
    for (const result of dispatch.filter((result) => result.observations > 0)) {
      const watching = result.watch.length === 0 ? "" : `様子を見る指示は ${result.watch.length} 件です。`;
      process.stdout.write(
        result.due === 0
          ? `${repo}: 観点 ${result.refiner} で判定に回る指示はありませんでした。${watching}\n`
          : `${repo}: 観点 ${result.refiner} が ${result.proposals.length} 件の提案を出しました。${watching}\n`,
      );
    }
    if (report !== null) {
      process.stdout.write(`  レポート: ${report}\n`);
    }
    for (const error of [normalize.error, ...dispatch.map((result) => result.error)].filter((error) => error !== null)) {
      process.stderr.write(`${repo}: ${error}\n次の実行でやり直します。\n`);
      process.exitCode = 1;
    }
  }

  printPublished(summary.published);
  process.stdout.write(`LLM の費用: $${summary.spentUsd.toFixed(3)}（上限 $${summary.budgetUsd}）\n`);
  const pending = summary.repos.reduce(
    (sum, repo) => sum + repo.normalize.pending + repo.dispatch.reduce((total, result) => total + result.pending, 0),
    0,
  );
  if (pending > 0) {
    process.stdout.write(`残りの ${pending} 件は次の実行で処理します。\n`);
  }
}
