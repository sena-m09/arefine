import { existsSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { readRepoConfig } from "../config/config.ts";
import { UNKNOWN_REPO_DIR, arefineHome, repoDir } from "../config/paths.ts";
import { proposalsFile, readProposals } from "./proposals.ts";
import type { Delivery, ProposalRecord } from "./proposals.ts";
import { repoRoot, resolveRepo } from "./repo.ts";
import { USER_LABEL, userDir } from "./user.ts";

const ISSUE_ONLY_FILES = [
  /^\.claude\/settings(\.local)?\.json$/,
  /^\.claude\/hooks\//,
  /^\.github\//,
  /^\.husky\//,
  /^lefthook\.ya?ml$/,
];

export type PublishItem = {
  refiner: string;
  title: string;
  change: string;
  groups: string[];
  kind: Delivery;
  target: string | null;
  account: string | null;
  files: string[];
  skip: string | null;
  notes: string[];
  warnings: string[];
};

export type PublishSection = { repo: string; items: PublishItem[] };

export function planPublish(env: NodeJS.ProcessEnv, options: { repo?: string } = {}): PublishSection[] {
  const home = arefineHome(env);
  if (!existsSync(home)) {
    return [];
  }
  const repos = readdirSync(home, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name !== UNKNOWN_REPO_DIR && entry.name.includes("__"))
    .map((entry) => entry.name.replace("__", "/"));
  const sections = [
    ...repos.map((repo) => ({ repo, dir: repoDir(home, repo) })),
    ...(options.repo === undefined ? [{ repo: USER_LABEL, dir: userDir(home) }] : []),
  ];
  return sections
    .filter(({ repo }) => options.repo === undefined || repo === options.repo)
    .map(({ repo, dir }) => ({ repo, items: planDir(home, dir, repos) }))
    .filter((section) => section.items.length > 0);
}

function planDir(home: string, dir: string, known: string[]): PublishItem[] {
  const refinersDir = join(dir, "refiners");
  if (!existsSync(refinersDir)) {
    return [];
  }
  return readdirSync(refinersDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(proposalsFile(dir, entry.name)))
    .flatMap((entry) => readProposals(dir, entry.name).map((record) => planItem(home, entry.name, record, known)));
}

function planItem(home: string, refiner: string, record: ProposalRecord, known: string[]): PublishItem {
  const base = {
    refiner,
    title: record.title,
    change: record.change,
    groups: record.groups,
    kind: record.delivery,
    target: null,
    account: null,
    files: record.files,
    notes: [],
    warnings: [],
  };
  const located = locate(record);
  if ("skip" in located) {
    return { ...base, skip: located.skip };
  }
  const { target, root } = located;
  const files = record.files.map((file) => relative(root, realFile(absolute(record.workdir ?? root, file))));
  const publish = readRepoConfig(repoDir(home, target)).publish;
  if (publish === null) {
    return { ...base, target, files, skip: `${target} の config.yaml で publish を有効にしていないので、レポートにだけ残します。` };
  }
  const issueOnly = files.filter((file) => ISSUE_ONLY_FILES.some((pattern) => pattern.test(file)));
  const notes = [
    ...(record.delivery === "pr" && issueOnly.length > 0
      ? [`${issueOnly.join("、")} は承認や自動の動きにかかわるファイルなので、PR でなく issue にします。`]
      : []),
    ...(record.delivery === "pr" && issueOnly.length === 0 && record.risky
      ? ["取り返しのつかない操作についての指示を含むので、PR でなく issue にします。"]
      : []),
  ];
  return {
    ...base,
    kind: notes.length > 0 ? "issue" : record.delivery,
    target,
    account: publish.account,
    files,
    skip: null,
    notes,
    warnings: warnings(`${record.title}\n${record.change}`, target, known),
  };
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
  const [first] = places;
  if (first === undefined || first.repo === null || first.root === null || places.some((place) => place.repo === null)) {
    return { skip: "書き換えるファイルがどのリポジトリのものか分からないので、レポートにだけ残します。" };
  }
  if (places.some((place) => place.repo !== first.repo)) {
    return { skip: "複数のリポジトリのファイルを書き換える提案なので、レポートにだけ残します。" };
  }
  return { target: first.repo, root: first.root };
}

function warnings(body: string, target: string, known: string[]): string[] {
  const [targetOwner] = target.split("/");
  const names = known
    .filter((repo) => repo !== target)
    .flatMap((repo) => {
      const [owner, name] = repo.split("/");
      return [repo, ...(name === undefined ? [] : [name]), ...(owner === undefined || owner === targetOwner ? [] : [owner])];
    });
  const found = [...new Set(names.filter((name) => body.includes(name)))];
  return [
    ...(body.includes(homedir()) || /\/Users\/|\/home\/[^/\s]+\//.test(body) ? ["本文に手元のパスが入っています。"] : []),
    ...(found.length > 0 ? [`本文にほかのリポジトリの名前（${found.join("、")}）が入っています。`] : []),
  ];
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
