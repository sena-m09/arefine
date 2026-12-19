import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { z } from "zod";
import { readRepoConfig } from "../config/config.ts";
import { UNKNOWN_REPO_DIR, arefineHome, repoDir } from "../config/paths.ts";
import { commitAndPush, prepareClone, stagedChange } from "../github/clone.ts";
import type { GitHub, GitHubResult, ItemKind } from "../github/gh.ts";
import type { Llm } from "../llm/claude.ts";
import type { Budget } from "./budget.ts";
import { parseJson } from "./jsonl.ts";
import { readObservations } from "./observation.ts";
import { optionsText, proposalsFile, readProposals } from "./proposals.ts";
import type { Delivery, ProposalOption, ProposalRecord } from "./proposals.ts";
import { readPublished, sameProposal, writePublished } from "./published.ts";
import type { ProposalKey, PublishedRecord } from "./published.ts";
import { readRegistry } from "./registry.ts";
import { repoRoot, resolveRepo } from "./repo.ts";
import { USER_LABEL, userDir } from "./user.ts";

export const OPEN_LIMIT = 10;
const QUOTE_LENGTH = 20;
const SHORTEST_UTTERANCE = 12;
const MIN_NON_ASCII_IN_QUOTE = 5;

const CLONE_DIR = "clone";

const EDIT_TOOLS = ["Read", "Glob", "Grep"];

const EDIT_SYSTEM = `あなたは、改善の提案をリポジトリに取り入れるための書き換えを考える役です。
作業フォルダは、そのリポジトリの既定のブランチを写したものです。ファイルを読んで、提案の「書き換えるファイル」をどう書き換えるかを edits で返してください。あなたはファイルに書き込みません。返した edits を、そのまま順に当てます。
- file は、提案の「書き換えるファイル」に挙げたパスをそのまま書きます。ほかのファイルは書き換えません
- 既にあるファイルを書き換えるときは、old_text にいまのファイルからそのまま写した部分を書き、new_text に置き換えたあとの文を書きます。old_text は、そのファイルの中にちょうど 1 回だけ出てくる長さにします
- 新しいファイルを作るときは、old_text を空にし、new_text にファイルの中身をすべて書きます
- そのファイルとリポジトリの既存の書き方（言語・見出し・番号の振り方）に合わせます
書き換えたら status を edited にします。提案がすでに取り入れられているときは、edits を空にして status を already にし、reason に理由を書いてください。ファイルの中身が提案と食い違っていて取り入れられないときは、edits を空にして status を conflict にし、reason に理由を書いてください。`;

const EditOutput = z.object({
  status: z.enum(["edited", "already", "conflict"]),
  reason: z.string(),
  edits: z.array(z.object({ file: z.string(), old_text: z.string(), new_text: z.string() })),
});
type Edit = z.infer<typeof EditOutput>["edits"][number];

const CandidateText = z.object({ id: z.string(), text: z.string() });

export type Editor = { llm: Llm; budget: Budget };

export type PublishItem = {
  dir: string;
  refiner: string;
  proposal: ProposalKey;
  title: string;
  change: string;
  body: string;
  utterances: string[];
  groups: string[];
  kind: Delivery;
  draft: boolean;
  pair: string | null;
  allowRepoNames: boolean;
  target: string | null;
  account: string | null;
  files: string[];
  skip: string | null;
  retry: boolean;
  notes: string[];
};

export type PublishSection = { repo: string; items: PublishItem[] };

export type PublishOutcome =
  | { item: PublishItem; result: "created"; kind: ItemKind; target: string; number: number; url: string; note: string | null }
  | { item: PublishItem; result: "skipped"; reason: string }
  | { item: PublishItem; result: "waiting"; reason: string }
  | { item: PublishItem; result: "failed"; error: string };

export type PublishSummary = { outcomes: PublishOutcome[]; errors: string[] };

export function planPublish(env: NodeJS.ProcessEnv, options: { repo?: string } = {}): PublishSection[] {
  const home = arefineHome(env);
  if (!existsSync(home)) {
    return [];
  }
  const repos = repoNames(home);
  const utterances = utteranceTexts(home);
  return sourceDirs(home, options)
    .map(({ repo, dir }) => ({ repo, items: planDir(home, dir, repos, utterances) }))
    .filter((section) => section.items.length > 0);
}

export function syncPublished(env: NodeJS.ProcessEnv, github: GitHub): string[] {
  const home = arefineHome(env);
  if (!existsSync(home)) {
    return [];
  }
  const errors: string[] = [];
  for (const { dir } of sourceDirs(home, {})) {
    for (const refiner of refinerNames(dir)) {
      const records = readPublished(dir, refiner);
      const updated = records.map((record) => {
        if (record.kind === "skipped" || record.state !== "open") {
          return record;
        }
        const account = readRepoConfig(repoDir(home, record.target)).publish?.account;
        if (account === undefined) {
          return record;
        }
        const state = github.state(record.target, account, { kind: record.kind, number: record.number });
        if (!state.ok) {
          errors.push(`${record.url} の状態を確かめられません: ${state.error}`);
          return record;
        }
        return { ...record, state: state.value };
      });
      if (updated.some((record, i) => record !== records[i])) {
        writePublished(dir, refiner, updated);
      }
    }
  }
  return errors;
}

export function publish(
  env: NodeJS.ProcessEnv,
  github: GitHub,
  editor: Editor,
  now: Date,
  options: { repo?: string } = {},
): PublishOutcome[] {
  const home = arefineHome(env);
  const context = { home, known: existsSync(home) ? repoNames(home) : [] };
  const counts = new Map<string, GitHubResult<number>>();
  const started = new Set<string>();
  const outcomes: PublishOutcome[] = [];
  for (const item of planPublish(env, options).flatMap((section) => section.items)) {
    const outcome = publishItem(item, github, editor, context, counts, item.pair !== null && !started.has(item.pair) ? 2 : 1);
    if (outcome.result === "created" && item.pair !== null) {
      started.add(item.pair);
    }
    if (outcome.result === "created" || outcome.result === "skipped") {
      writePublished(item.dir, item.refiner, [...readPublished(item.dir, item.refiner), record(item, outcome, now)]);
    }
    outcomes.push(outcome);
  }
  return outcomes;
}

type Place = { target: string; account: string };
type Context = { home: string; known: string[] };

function publishItem(
  item: PublishItem,
  github: GitHub,
  editor: Editor,
  context: Context,
  counts: Map<string, GitHubResult<number>>,
  slots: number,
): PublishOutcome {
  if (item.skip !== null) {
    return item.retry ? { item, result: "waiting", reason: item.skip } : { item, result: "skipped", reason: item.skip };
  }
  if (item.target === null || item.account === null) {
    return { item, result: "waiting", reason: "出す先が決まっていません。" };
  }
  const place = { target: item.target, account: item.account };
  const count = counts.get(place.target) ?? github.openCount(place.target, place.account);
  counts.set(place.target, count);
  if (!count.ok) {
    return { item, result: "failed", error: count.error };
  }
  if (count.value + slots > OPEN_LIMIT) {
    return {
      item,
      result: "waiting",
      reason:
        slots === 1
          ? `${place.target} に aRefine が出して開いたままの issue と PR が ${OPEN_LIMIT} 件あるので、閉じられてから出します。`
          : `${place.target} に aRefine が出して開いたままの issue と PR が ${count.value} 件あり、入れ方ごとの 2 つの PR を出すと ${OPEN_LIMIT} 件を超えるので、閉じられてから出します。`,
    };
  }
  const outcome = item.kind === "pr" ? pullRequest(item, place, github, editor, context) : issue(item, place, github, item.body, null);
  if (outcome.result === "created") {
    counts.set(place.target, { ok: true, value: count.value + 1 });
  }
  return outcome;
}

function issue(item: PublishItem, place: Place, github: GitHub, body: string, note: string | null): PublishOutcome {
  const created = github.createIssue(place.target, place.account, { title: item.title, body });
  return created.ok
    ? { item, result: "created", kind: "issue", target: place.target, note, ...created.value }
    : { item, result: "failed", error: created.error };
}

function pullRequest(item: PublishItem, place: Place, github: GitHub, editor: Editor, context: Context): PublishOutcome {
  const branch = branchName(item);
  const found = github.findPullRequest(place.target, place.account, branch);
  if (!found.ok) {
    return { item, result: "failed", error: found.error };
  }
  if (found.value !== null) {
    return { item, result: "created", kind: "pr", target: place.target, note: null, ...found.value };
  }
  const remote = github.remote(place.target, place.account);
  if (!remote.ok) {
    return { item, result: "failed", error: remote.error };
  }
  if (editor.budget.exhausted) {
    return { item, result: "waiting", reason: "LLM の予算を使い切ったので、次の実行で書き換えます。" };
  }
  const dir = join(repoDir(context.home, place.target), CLONE_DIR);
  const prepared = prepareClone(dir, remote.value, branch);
  if (!prepared.ok) {
    return { item, result: "failed", error: prepared.error };
  }
  const edited = edit(item, dir, editor);
  if (!edited.ok) {
    return { item, result: "failed", error: edited.error };
  }
  if (edited.value.status === "already") {
    return { item, result: "skipped", reason: `もう取り入れてあるので、出しません。${edited.value.reason}` };
  }
  const fallback = (problem: string, detail = "") =>
    issue(item, place, github, proposalBody("issue", item.refiner, item.change, item.files, false), `${problem}PR でなく issue にしました。${detail}`);
  if (edited.value.status === "conflict") {
    return fallback("既定のブランチのファイルが提案と食い違っていて書き換えられなかったので、", edited.value.reason);
  }
  const unapplied = applyEdits(dir, item.files, edited.value.edits);
  if (unapplied !== null) {
    return fallback(unapplied);
  }
  const change = stagedChange(dir, remote.value);
  if (!change.ok) {
    return { item, result: "failed", error: change.error };
  }
  if (change.value.files.length === 0) {
    return { item, result: "skipped", reason: "書き換えても差分が出なかったので、出しません。" };
  }
  const leaked = leaks(change.value.added, "書き換えた中身", place.target, item.allowRepoNames ? [] : context.known, item.utterances);
  if (leaked !== null) {
    return fallback(leaked);
  }
  const pushed = commitAndPush(dir, remote.value, branch, item.title);
  if (!pushed.ok) {
    return { item, result: "failed", error: pushed.error };
  }
  const created = github.createPullRequest(place.target, place.account, {
    title: item.title,
    body: item.body,
    head: branch,
    base: prepared.value.base,
    draft: item.draft,
  });
  return created.ok
    ? { item, result: "created", kind: "pr", target: place.target, note: null, ...created.value }
    : { item, result: "failed", error: created.error };
}

function branchName(item: PublishItem): string {
  const { at, title, option } = item.proposal;
  const hash = createHash("sha1")
    .update([item.dir, at, title, ...(option === null ? [] : [String(option)])].join("\n"))
    .digest("hex")
    .slice(0, 8);
  return `arefine/${item.refiner}/${item.groups.join("-")}-${hash}`;
}

function edit(item: PublishItem, dir: string, editor: Editor): GitHubResult<z.infer<typeof EditOutput>> {
  const result = editor.llm({
    system: EDIT_SYSTEM,
    prompt: [`提案: ${item.title}`, "", item.change.trim(), "", "書き換えるファイル:", ...item.files.map((file) => `- ${file}`)].join("\n"),
    schema: z.toJSONSchema(EditOutput),
    maxBudgetUsd: editor.budget.remainingUsd,
    cwd: dir,
    tools: EDIT_TOOLS,
    allow: [],
  });
  editor.budget.charge(result.costUsd);
  if (!result.ok) {
    return { ok: false, error: result.error };
  }
  const parsed = EditOutput.safeParse(result.output);
  return parsed.success ? { ok: true, value: parsed.data } : { ok: false, error: "書き換えた claude の答えが想定した形ではありません。" };
}

function applyEdits(dir: string, files: string[], edits: Edit[]): string | null {
  const extra = [...new Set(edits.map((edit) => edit.file).filter((file) => !files.includes(file)))];
  if (extra.length > 0) {
    return `提案に挙げていないファイル（${extra.join("、")}）まで書き換えようとしたので、`;
  }
  const unsafe = [...new Set(edits.map((edit) => edit.file))].filter((file) => !writableInside(dir, file));
  if (unsafe.length > 0) {
    return `書き換える先（${unsafe.join("、")}）が aRefine 専用の clone の中のファイルではないので、`;
  }
  const contents = new Map<string, string>();
  for (const { file, old_text, new_text } of edits) {
    const current = contents.get(file) ?? readIfExists(join(dir, file));
    if (old_text === "") {
      if (current !== null) {
        return `既にある ${file} を新しいファイルとして書こうとしたので、`;
      }
      contents.set(file, new_text);
      continue;
    }
    if (current === null || current.split(old_text).length !== 2) {
      return `${file} の中で書き換える箇所を 1 つに決められなかったので、`;
    }
    contents.set(file, current.replace(old_text, () => new_text));
  }
  for (const [file, text] of contents) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), text);
  }
  return null;
}

function writableInside(dir: string, file: string): boolean {
  const path = join(dir, file);
  return inside(dir, path) && entryKind(path) !== "other";
}

function entryKind(path: string): "missing" | "file" | "other" {
  try {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat === undefined) {
      return "missing";
    }
    return stat.isFile() ? "file" : "other";
  } catch {
    return "other";
  }
}

function readIfExists(path: string): string | null {
  return existsSync(path) ? readFileSync(path, "utf8") : null;
}

function record(
  item: PublishItem,
  outcome: Extract<PublishOutcome, { result: "created" | "skipped" }>,
  now: Date,
): PublishedRecord {
  const base = { at: now.toISOString(), proposal: item.proposal, groups: item.groups };
  return outcome.result === "skipped"
    ? { ...base, kind: "skipped", reason: outcome.reason }
    : { ...base, kind: outcome.kind, target: outcome.target, number: outcome.number, url: outcome.url, state: "open" };
}

function sourceDirs(home: string, options: { repo?: string }): { repo: string; dir: string }[] {
  return [
    ...repoNames(home).map((repo) => ({ repo, dir: repoDir(home, repo) })),
    ...(options.repo === undefined ? [{ repo: USER_LABEL, dir: userDir(home) }] : []),
  ].filter(({ repo }) => options.repo === undefined || repo === options.repo);
}

function repoNames(home: string): string[] {
  return readdirSync(home, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name !== UNKNOWN_REPO_DIR && entry.name.includes("__"))
    .map((entry) => entry.name.replace("__", "/"));
}

function refinerNames(dir: string): string[] {
  const refinersDir = join(dir, "refiners");
  if (!existsSync(refinersDir)) {
    return [];
  }
  return readdirSync(refinersDir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
}

type Unit = { proposal: ProposalRecord; key: ProposalKey; option: (ProposalOption & { index: number }) | null };

function units(proposal: ProposalRecord): Unit[] {
  const key = { at: proposal.at, title: proposal.title };
  return proposal.options.length === 2
    ? proposal.options.map((option, index) => ({ proposal, key: { ...key, option: index }, option: { ...option, index } }))
    : [{ proposal, key: { ...key, option: null }, option: null }];
}

function sameSource(a: { at: string; title: string }, b: { at: string; title: string }): boolean {
  return a.at === b.at && a.title === b.title;
}

function planDir(home: string, dir: string, known: string[], utterances: () => ReadonlyMap<string, string>): PublishItem[] {
  return refinerNames(dir)
    .filter((refiner) => existsSync(proposalsFile(dir, refiner)))
    .flatMap((refiner) => {
      const published = readPublished(dir, refiner);
      const groupTexts = (ids: string[]) => {
        const members = new Set(
          (readRegistry(dir, refiner)?.groups ?? []).filter((group) => ids.includes(group.id)).flatMap((group) => group.observation_ids),
        );
        const texts = utterances();
        return readObservations(dir)
          .filter((observation) => members.has(observation.id))
          .flatMap((observation) => texts.get(observation.ref.candidate ?? "") ?? []);
      };
      const issuedBy = (unit: Unit) =>
        published.flatMap((record) => (record.kind === "skipped" || sameSource(record.proposal, unit.key) ? [] : record.groups));
      const siblingsOf = (unit: Unit) =>
        published.filter((record) => sameSource(record.proposal, unit.key) && record.proposal.option !== unit.key.option);
      const pending = readProposals(dir, refiner)
        .flatMap(units)
        .filter((unit) => !published.some((record) => sameProposal(record, unit.key)));
      return pending
        .reduce<{ items: PublishItem[]; claimed: { key: ProposalKey; groups: string[] }[] }>(
          (acc, unit) => {
            const siblings = siblingsOf(unit);
            const planned = {
              ...planItem(home, dir, refiner, unit, known, groupTexts),
              pair: unit.option !== null && siblings.length === 0 ? JSON.stringify([unit.key.at, unit.key.title]) : null,
            };
            const claimedByOthers = acc.claimed.filter((claim) => !sameSource(claim.key, unit.key)).flatMap((claim) => claim.groups);
            const held = planned.skip === null ? holdBack(unit, siblings, issuedBy(unit), claimedByOthers) : null;
            const item = held === null ? planned : { ...planned, ...held };
            return {
              items: [...acc.items, item],
              claimed: item.skip === null ? [...acc.claimed, { key: unit.key, groups: unit.proposal.groups }] : acc.claimed,
            };
          },
          { items: [], claimed: [] },
        )
        .items;
    });
}

function holdBack(
  unit: Unit,
  siblings: PublishedRecord[],
  issued: string[],
  claimed: string[],
): { skip: string; retry: boolean } | null {
  if (siblings.some((record) => record.kind !== "skipped" && record.state === "adopted")) {
    return { skip: "もう一方の入れ方の PR がマージされたので、出しません。", retry: false };
  }
  if (unit.proposal.groups.some((group) => issued.includes(group))) {
    return { skip: "同じまとまりから出した issue か PR があるので、出しません。", retry: false };
  }
  if (unit.proposal.groups.some((group) => claimed.includes(group))) {
    return { skip: "同じまとまりから出す別の提案が先にあるので、そちらを出してから決めます。", retry: true };
  }
  return null;
}

function planItem(
  home: string,
  dir: string,
  refiner: string,
  { proposal, key, option }: Unit,
  known: string[],
  groupTexts: (ids: string[]) => string[],
): PublishItem {
  const title = option === null ? proposal.title : `${proposal.title}（案 ${option.index + 1}：${option.label}）`;
  const change = optionsText(proposal.change, option === null ? proposal.options : [option]);
  const proposed = option === null ? proposal.files : option.files;
  const paired = option !== null;
  const base = {
    dir,
    refiner,
    proposal: key,
    title,
    change,
    body: proposalBody(proposal.delivery, refiner, change, proposed, paired),
    utterances: [],
    groups: proposal.groups,
    kind: proposal.delivery,
    draft: false,
    pair: null,
    allowRepoNames: false,
    target: null,
    account: null,
    files: proposed,
    retry: false,
    notes: [],
  };
  if (proposal.groups.length === 0) {
    return { ...base, skip: "根拠にしたまとまりが分からない提案なので、レポートにだけ残します。" };
  }
  const located = locate(proposed, proposal.workdir);
  if ("skip" in located) {
    return { ...base, skip: located.skip };
  }
  const { target, root } = located;
  const files = proposed.map((file) => relative(root, realFile(absolute(proposal.workdir ?? root, file))));
  const body = proposalBody("issue", refiner, change, files, false);
  const utterances = groupTexts(proposal.groups);
  const publish = readRepoConfig(repoDir(home, target)).publish;
  const allowRepoNames = publish?.allow_repo_names ?? false;
  const leaked = leaks(`${title}\n${body}`, "本文", target, allowRepoNames ? [] : known, utterances);
  if (leaked !== null) {
    return { ...base, target, files, body, skip: `${leaked}レポートにだけ残します。` };
  }
  if (publish === null) {
    return {
      ...base,
      target,
      files,
      body,
      retry: true,
      skip: `${target} の config.yaml で publish を有効にしていないので、レポートにだけ残します。`,
    };
  }
  const draft = proposal.delivery === "pr" && proposal.risky;
  return {
    ...base,
    draft,
    allowRepoNames,
    target,
    account: publish.account,
    files,
    body: proposalBody(proposal.delivery, refiner, change, files, paired),
    utterances,
    skip: null,
    notes: draft ? ["取り返しのつかない操作についての指示を含むので、Draft の PR にします。"] : [],
  };
}

function proposalBody(kind: Delivery, refiner: string, change: string, files: string[], paired: boolean): string {
  const reject =
    kind === "issue"
      ? "取り入れないときは、「Close as not planned」で閉じてください。"
      : paired
        ? "この提案には入れ方が 2 つあり、入れ方ごとに PR を出しています。見比べて片方をマージし、もう片方はマージせずに閉じてください。どちらも取り入れないときは、2 つともマージせずに閉じてください。"
        : "取り入れないときは、マージせずに閉じてください。";
  return [
    change.trim(),
    "",
    "---",
    "",
    `書き換えるファイル: ${files.map((file) => `\`${file}\``).join("、")}`,
    "",
    `aRefine の観点 ${refiner} が、セッションで繰り返し出た指示から出した提案です。${reject}同じ指示からは、もう提案しません。`,
  ].join("\n");
}

function locate(files: string[], workdir: string | null): { target: string; root: string } | { skip: string } {
  if (files.length === 0) {
    return { skip: "書き換えるファイルが分からないので、レポートにだけ残します。" };
  }
  if (workdir === null) {
    return { skip: "観点が読んだ作業フォルダが分からないので、レポートにだけ残します。" };
  }
  const outside = files.filter((file) => !inside(workdir, absolute(workdir, file)));
  if (outside.length > 0) {
    return { skip: `作業フォルダの外のファイル（${outside.join("、")}）を書き換える提案なので、レポートにだけ残します。` };
  }
  const places = files.map((file) => {
    const folder = existingFolder(dirname(absolute(workdir, file)));
    return { repo: resolveRepo(folder), root: repoRoot(folder) };
  });
  const [first] = places;
  if (first === undefined || first.repo === null || first.root === null || places.some((place) => place.repo === null)) {
    return { skip: "書き換えるファイルがどのリポジトリのものか分からないので、レポートにだけ残します。" };
  }
  if (places.some((place) => place.repo !== first.repo)) {
    return { skip: "複数のリポジトリのファイルを書き換える提案なので、レポートにだけ残します。" };
  }
  return { target: first.repo, root: first.root };
}

function leaks(body: string, where: string, target: string, known: string[], utterances: string[]): string | null {
  const [targetOwner] = target.split("/");
  const names = known
    .filter((repo) => repo !== target)
    .flatMap((repo) => {
      const [owner, name] = repo.split("/");
      return [repo, ...(name === undefined ? [] : [name]), ...(owner === undefined || owner === targetOwner ? [] : [owner])];
    });
  const found = [...new Set(names.filter((name) => body.includes(name)))];
  if (body.includes(homedir()) || /\/Users\/|\/home\/[^/\s]+\//.test(body)) {
    return `${where}に手元のパスが入っているので、`;
  }
  if (found.length > 0) {
    return `${where}にほかのリポジトリの名前（${found.join("、")}）が入っているので、`;
  }
  if (utterances.some((text) => quotes(body, text))) {
    return `${where}に発話がそのまま入っているので、`;
  }
  return null;
}

function quotes(body: string, utterance: string): boolean {
  const text = utterance.replace(/\s+/g, " ").trim();
  if (text.length < SHORTEST_UTTERANCE) {
    return false;
  }
  const flat = body.replace(/\s+/g, " ");
  const length = Math.min(QUOTE_LENGTH, text.length);
  return Array.from({ length: text.length - length + 1 }, (_, start) => text.slice(start, start + length)).some(
    (piece) => (piece.match(/[^\x20-\x7e]/g) ?? []).length >= MIN_NON_ASCII_IN_QUOTE && flat.includes(piece),
  );
}

function utteranceTexts(home: string): () => ReadonlyMap<string, string> {
  const cache: Map<string, string>[] = [];
  return () => {
    const [cached] = cache;
    if (cached !== undefined) {
      return cached;
    }
    const texts = new Map(
      readdirSync(home, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && existsSync(join(home, entry.name, "candidates.jsonl")))
        .flatMap((entry) => readFileSync(join(home, entry.name, "candidates.jsonl"), "utf8").split("\n"))
        .flatMap((line) => {
          const candidate = CandidateText.safeParse(parseJson(line));
          return candidate.success ? [[candidate.data.id, candidate.data.text] as const] : [];
        }),
    );
    cache.push(texts);
    return texts;
  };
}

function absolute(workdir: string, file: string): string {
  return isAbsolute(file) ? file : resolve(workdir, file);
}

function inside(folder: string, file: string): boolean {
  const path = relative(real(folder), realFile(file));
  return !path.startsWith("..") && !isAbsolute(path);
}

function realFile(file: string): string {
  const folder = existingFolder(dirname(file));
  return join(real(folder), relative(folder, file));
}

function existingFolder(folder: string): string {
  return existsSync(folder) || dirname(folder) === folder ? folder : existingFolder(dirname(folder));
}

function real(path: string): string {
  return existsSync(path) ? realpathSync(path) : path;
}
