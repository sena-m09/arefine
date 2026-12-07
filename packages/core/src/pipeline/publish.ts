import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { z } from "zod";
import { readRepoConfig } from "../config/config.ts";
import { UNKNOWN_REPO_DIR, arefineHome, repoDir } from "../config/paths.ts";
import type { GitHub, GitHubResult } from "../github/gh.ts";
import { parseJson } from "./jsonl.ts";
import { readObservations } from "./observation.ts";
import { proposalsFile, readProposals } from "./proposals.ts";
import type { Delivery, ProposalRecord } from "./proposals.ts";
import { readPublished, sameProposal, writePublished } from "./published.ts";
import type { PublishedRecord } from "./published.ts";
import { readRegistry } from "./registry.ts";
import { repoRoot, resolveRepo } from "./repo.ts";
import { USER_LABEL, userDir } from "./user.ts";

export const OPEN_LIMIT = 10;
const QUOTE_LENGTH = 20;
const SHORTEST_UTTERANCE = 12;
const MIN_NON_ASCII_IN_QUOTE = 5;

const ISSUE_ONLY_FILES = [
  /^\.claude\/settings(\.local)?\.json$/,
  /^\.claude\/hooks\//,
  /^\.github\//,
  /^\.husky\//,
  /^lefthook\.ya?ml$/,
];

const CandidateText = z.object({ id: z.string(), text: z.string() });

export type PublishItem = {
  dir: string;
  refiner: string;
  proposal: { at: string; title: string };
  title: string;
  body: string;
  groups: string[];
  kind: Delivery;
  target: string | null;
  account: string | null;
  files: string[];
  skip: string | null;
  retry: boolean;
  notes: string[];
};

export type PublishSection = { repo: string; items: PublishItem[] };

export type PublishOutcome =
  | { item: PublishItem; result: "created"; target: string; number: number; url: string }
  | { item: PublishItem; result: "skipped"; reason: string }
  | { item: PublishItem; result: "waiting"; reason: string }
  | { item: PublishItem; result: "failed"; error: string };

export type PublishSummary = { outcomes: PublishOutcome[]; errors: string[] };

export function planPublish(env: NodeJS.ProcessEnv, options: { repo?: string | null } = {}): PublishSection[] {
  const home = arefineHome(env);
  if (!existsSync(home)) {
    return [];
  }
  const repos = repoNames(home);
  const utterances = utteranceTexts(home);
  return sourceDirs(home, options.repo ?? null)
    .map(({ repo, dir }) => ({ repo, items: planDir(home, dir, repos, utterances) }))
    .filter((section) => section.items.length > 0);
}

export function syncPublished(env: NodeJS.ProcessEnv, github: GitHub): string[] {
  const home = arefineHome(env);
  if (!existsSync(home)) {
    return [];
  }
  const errors: string[] = [];
  for (const { dir } of sourceDirs(home, null)) {
    for (const refiner of refinerNames(dir)) {
      const records = readPublished(dir, refiner);
      const updated = records.map((record) => {
        if (record.kind === "skipped" || record.state !== "open") {
          return record;
        }
        const account = readRepoConfig(repoDir(home, record.target)).publish?.account ?? null;
        if (account === null) {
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

export function publish(env: NodeJS.ProcessEnv, github: GitHub, now: Date, options: { repo?: string | null } = {}): PublishOutcome[] {
  const counts = new Map<string, GitHubResult<number>>();
  const outcomes: PublishOutcome[] = [];
  for (const item of planPublish(env, options).flatMap((section) => section.items)) {
    const outcome = publishItem(item, github, counts);
    if (outcome.result === "created" || outcome.result === "skipped") {
      writePublished(item.dir, item.refiner, [...readPublished(item.dir, item.refiner), record(item, outcome, now)]);
    }
    outcomes.push(outcome);
  }
  return outcomes;
}

function publishItem(item: PublishItem, github: GitHub, counts: Map<string, GitHubResult<number>>): PublishOutcome {
  if (item.skip !== null) {
    return item.retry ? { item, result: "waiting", reason: item.skip } : { item, result: "skipped", reason: item.skip };
  }
  if (item.target === null || item.account === null) {
    return { item, result: "waiting", reason: "出す先が決まっていません。" };
  }
  if (item.kind === "pr") {
    return { item, result: "waiting", reason: "Draft PR を出す処理はまだないので、出せるようになってから出します。" };
  }
  const count = counts.get(item.target) ?? github.openCount(item.target, item.account);
  counts.set(item.target, count);
  if (!count.ok) {
    return { item, result: "failed", error: count.error };
  }
  if (count.value >= OPEN_LIMIT) {
    return {
      item,
      result: "waiting",
      reason: `${item.target} に aRefine が出して開いたままの issue と PR が ${OPEN_LIMIT} 件あるので、閉じられてから出します。`,
    };
  }
  const created = github.createIssue(item.target, item.account, { title: item.title, body: item.body });
  if (!created.ok) {
    return { item, result: "failed", error: created.error };
  }
  counts.set(item.target, { ok: true, value: count.value + 1 });
  return { item, result: "created", target: item.target, ...created.value };
}

function record(
  item: PublishItem,
  outcome: Extract<PublishOutcome, { result: "created" | "skipped" }>,
  now: Date,
): PublishedRecord {
  const base = { at: now.toISOString(), proposal: item.proposal, groups: item.groups };
  return outcome.result === "skipped"
    ? { ...base, kind: "skipped", reason: outcome.reason }
    : { ...base, kind: item.kind, target: outcome.target, number: outcome.number, url: outcome.url, state: "open" };
}

function sourceDirs(home: string, requested: string | null): { repo: string; dir: string }[] {
  return [
    ...repoNames(home).map((repo) => ({ repo, dir: repoDir(home, repo) })),
    ...(requested === null ? [{ repo: USER_LABEL, dir: userDir(home) }] : []),
  ].filter(({ repo }) => requested === null || repo === requested);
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
      const issued = published.flatMap((record) => (record.kind === "skipped" ? [] : record.groups));
      const pending = readProposals(dir, refiner).filter((proposal) => !published.some((record) => sameProposal(record, proposal)));
      return pending
        .reduce<{ items: PublishItem[]; claimed: string[] }>(
          (acc, proposal) => {
            const planned = planItem(home, dir, refiner, proposal, known, groupTexts);
            const item =
              planned.skip !== null
                ? planned
                : proposal.groups.some((group) => issued.includes(group))
                  ? { ...planned, skip: "同じまとまりから出した issue か PR があるので、出しません。", retry: false }
                  : proposal.groups.some((group) => acc.claimed.includes(group))
                    ? { ...planned, skip: "同じまとまりから出す別の提案が先にあるので、そちらを出してから決めます。", retry: true }
                    : planned;
            return { items: [...acc.items, item], claimed: item.skip === null ? [...acc.claimed, ...proposal.groups] : acc.claimed };
          },
          { items: [], claimed: [] },
        )
        .items;
    });
}

function planItem(
  home: string,
  dir: string,
  refiner: string,
  proposal: ProposalRecord,
  known: string[],
  groupTexts: (ids: string[]) => string[],
): PublishItem {
  const base = {
    dir,
    refiner,
    proposal: { at: proposal.at, title: proposal.title },
    title: proposal.title,
    body: issueBody(refiner, proposal.change, proposal.files),
    groups: proposal.groups,
    kind: proposal.delivery,
    target: null,
    account: null,
    files: proposal.files,
    retry: false,
    notes: [],
  };
  if (proposal.groups.length === 0) {
    return { ...base, skip: "根拠にしたまとまりが分からない提案なので、レポートにだけ残します。" };
  }
  const located = locate(proposal);
  if ("skip" in located) {
    return { ...base, skip: located.skip };
  }
  const { target, root } = located;
  const files = proposal.files.map((file) => relative(root, realFile(absolute(proposal.workdir ?? root, file))));
  const body = issueBody(refiner, proposal.change, files);
  const leaked = leaks(`${proposal.title}\n${body}`, target, known, groupTexts(proposal.groups));
  if (leaked !== null) {
    return { ...base, target, files, body, skip: `${leaked}レポートにだけ残します。` };
  }
  const publish = readRepoConfig(repoDir(home, target)).publish;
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
  const issueOnly = files.filter((file) => ISSUE_ONLY_FILES.some((pattern) => pattern.test(file)));
  const notes =
    proposal.delivery !== "pr"
      ? []
      : issueOnly.length > 0
        ? [`${issueOnly.join("、")} は承認や自動の動きにかかわるファイルなので、PR でなく issue にします。`]
        : proposal.risky
          ? ["取り返しのつかない操作についての指示を含むので、PR でなく issue にします。"]
          : proposal.loosens_approval
            ? ["承認や確認を省く方向の変更なので、PR でなく issue にします。"]
            : [];
  return {
    ...base,
    kind: notes.length > 0 ? "issue" : proposal.delivery,
    target,
    account: publish.account,
    files,
    body,
    skip: null,
    notes,
  };
}

function issueBody(refiner: string, change: string, files: string[]): string {
  return [
    change.trim(),
    "",
    "---",
    "",
    `書き換えるファイル: ${files.map((file) => `\`${file}\``).join("、")}`,
    "",
    `aRefine の観点 ${refiner} が、セッションで繰り返し出た指示から出した提案です。取り入れないときは「Close as not planned」で閉じてください。同じ指示からは、もう提案しません。`,
  ].join("\n");
}

function locate(record: ProposalRecord): { target: string; root: string } | { skip: string } {
  if (record.files.length === 0) {
    return { skip: "書き換えるファイルが分からないので、レポートにだけ残します。" };
  }
  if (record.workdir === null) {
    return { skip: "観点が読んだ作業フォルダが分からないので、レポートにだけ残します。" };
  }
  const workdir = record.workdir;
  const outside = record.files.filter((file) => !inside(workdir, absolute(workdir, file)));
  if (outside.length > 0) {
    return { skip: `作業フォルダの外のファイル（${outside.join("、")}）を書き換える提案なので、レポートにだけ残します。` };
  }
  const places = record.files.map((file) => {
    const folder = existingFolder(dirname(absolute(workdir, file)));
    return { repo: resolveRepo(folder), root: repoRoot(folder) };
  });
  const [first = null] = places;
  if (first === null || first.repo === null || first.root === null || places.some((place) => place.repo === null)) {
    return { skip: "書き換えるファイルがどのリポジトリのものか分からないので、レポートにだけ残します。" };
  }
  if (places.some((place) => place.repo !== first.repo)) {
    return { skip: "複数のリポジトリのファイルを書き換える提案なので、レポートにだけ残します。" };
  }
  return { target: first.repo, root: first.root };
}

function leaks(body: string, target: string, known: string[], utterances: string[]): string | null {
  const [targetOwner] = target.split("/");
  const names = known
    .filter((repo) => repo !== target)
    .flatMap((repo) => {
      const [owner = null, name = null] = repo.split("/");
      return [repo, ...(name === null ? [] : [name]), ...(owner === null || owner === targetOwner ? [] : [owner])];
    });
  const found = [...new Set(names.filter((name) => body.includes(name)))];
  if (body.includes(homedir()) || /\/Users\/|\/home\/[^/\s]+\//.test(body)) {
    return "本文に手元のパスが入っているので、";
  }
  if (found.length > 0) {
    return `本文にほかのリポジトリの名前（${found.join("、")}）が入っているので、`;
  }
  if (utterances.some((text) => quotes(body, text))) {
    return "本文に発話がそのまま入っているので、";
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
    const [cached = null] = cache;
    if (cached !== null) {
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
