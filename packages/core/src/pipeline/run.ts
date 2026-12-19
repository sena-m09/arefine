import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { includedRepos, loadConfig, readRepoConfig, withRepoConfig } from "../config/config.ts";
import { UNKNOWN_REPO_DIR, USER_DIR, arefineHome } from "../config/paths.ts";
import type { GitHub } from "../github/gh.ts";
import type { Llm } from "../llm/claude.ts";
import { Budget } from "./budget.ts";
import { collect } from "./collect.ts";
import type { CollectSummary } from "./collect.ts";
import { dispatchRepo, markDispatched } from "./dispatch.ts";
import type { DispatchResult, DispatchTarget } from "./dispatch.ts";
import { normalizeRepo } from "./normalize.ts";
import { observationsFile } from "./observation.ts";
import type { NormalizeResult } from "./normalize.ts";
import { BUILTIN_REFINERS_DIR, enabledRefiners } from "./refiners.ts";
import type { MissingRefiner, Refiner } from "./refiners.ts";
import { appendProposals, deliveryOf } from "./proposals.ts";
import { publish, syncPublished } from "./publish.ts";
import type { PublishSummary } from "./publish.ts";
import { writeRegistry } from "./registry.ts";
import { writeReport } from "./report.ts";
import { USER_LABEL, gatherUserObservations, userDir } from "./user.ts";

const UNKNOWN_LABEL = "リポジトリが分からない発話";

type RepoRun = {
  repo: string;
  normalize: NormalizeResult;
  dispatch: (DispatchResult & { refiner: string })[];
  report: string | null;
};

export type RunSummary = {
  collected: CollectSummary;
  refiners: string[];
  missing: MissingRefiner[];
  repos: RepoRun[];
  spentUsd: number;
  budgetUsd: number;
  repoNotFound: { requested: string; known: string[] } | null;
  published: PublishSummary;
};

export type RunProgress =
  | { phase: "collect" }
  | { phase: "normalize"; repo: string; done: number; total: number }
  | { phase: "dispatch"; repo: string; refiner: string; observations: number };

export type RunOptions = {
  llm: Llm;
  github: GitHub;
  now: Date;
  onProgress?: (progress: RunProgress) => void;
  repo?: string;
  builtinRefinersDir?: string;
};

export function run(env: NodeJS.ProcessEnv, options: RunOptions): RunSummary {
  const notify = options.onProgress ?? (() => {});
  notify({ phase: "collect" });
  const collected = collect(env);
  const home = arefineHome(env);
  const config = loadConfig(home);
  const budget = new Budget(config.budget_usd);
  const hubOf = includedRepos(home);
  const all = listRepoDirs(home).filter(({ repo }) => !hubOf.has(repo));
  const requested = options.repo === undefined ? undefined : (hubOf.get(options.repo) ?? options.repo);
  const matched = requested === undefined ? all : all.filter(({ repo }) => repo === requested);
  const targets = matched.map((target) => {
    const repoConfig = readRepoConfig(target.dir);
    return {
      ...target,
      checkout: repoConfig.checkout,
      proposeTo: repoConfig.propose_to,
      ...enabledRefiners(withRepoConfig(config, repoConfig), options.builtinRefinersDir ?? BUILTIN_REFINERS_DIR),
    };
  });
  const userConfig = readRepoConfig(userDir(home));
  const settingsOnly = Object.fromEntries(Object.entries(config.refiners).map(([name, { enabled: _enabled, ...settings }]) => [name, settings]));
  const user = {
    dir: userDir(home),
    checkout: userConfig.checkout,
    proposeTo: userConfig.propose_to,
    ...enabledRefiners(withRepoConfig({ ...config, refiners: settingsOnly }, userConfig), options.builtinRefinersDir ?? BUILTIN_REFINERS_DIR),
  };
  const enabled = [...targets, user];
  const summary = (
    repos: RepoRun[],
    published: PublishSummary = { outcomes: [], errors: [] },
    repoNotFound: RunSummary["repoNotFound"] = null,
  ): RunSummary => ({
    collected,
    refiners: [...new Set(enabled.flatMap(({ refiners }) => refiners.map((refiner) => refiner.name)))].toSorted(),
    missing: [...new Map(enabled.flatMap(({ missing }) => missing).map((entry) => [entry.name, entry])).values()].toSorted((a, b) =>
      a.name.localeCompare(b.name),
    ),
    repos,
    spentUsd: budget.spentUsd,
    budgetUsd: budget.limitUsd,
    repoNotFound,
    published,
  });
  if (options.repo !== undefined && targets.length === 0) {
    return summary([], undefined, { requested: options.repo, known: all.map(({ repo }) => repo).toSorted() });
  }

  const active = enabled.some(({ refiners }) => refiners.length > 0);
  const errors = active ? syncPublished(env, options.github) : [];
  const context = { llm: options.llm, budget, now: options.now, notify };
  const published = () => ({
    outcomes: active ? publish(env, options.github, { llm: options.llm, budget }, options.now, requested === undefined ? {} : { repo: requested }) : [],
    errors,
  });
  const repos = targets
    .filter((target) => target.refiners.length > 0)
    .map(({ dir, repo, checkout, proposeTo, refiners }) =>
      processDir(
        context,
        dir,
        repo,
        { label: `リポジトリ ${repo}`, checkout, proposeTo, accepts: (observation) => observation.scope !== "user" },
        refiners,
      ),
    );
  if (requested !== undefined || user.refiners.length === 0) {
    return summary(repos, published());
  }
  gatherUserObservations(home);
  const userRun = processDir(context, user.dir, USER_LABEL, { label: USER_LABEL, checkout: user.checkout, proposeTo: user.proposeTo, accepts: () => true }, user.refiners);
  const unknownRun = {
    repo: UNKNOWN_LABEL,
    normalize: normalizeRepo(join(home, UNKNOWN_REPO_DIR), null, options.llm, budget, (done, total) =>
      notify({ phase: "normalize", repo: UNKNOWN_LABEL, done, total }),
    ),
    dispatch: [],
    report: null,
  };
  return summary([...repos, userRun, unknownRun], published());
}

type Context = { llm: Llm; budget: Budget; now: Date; notify: (progress: RunProgress) => void };

function processDir(context: Context, dir: string, repo: string, target: DispatchTarget, refiners: Refiner[]): RepoRun {
  const { llm, budget, now, notify } = context;
  const normalized = normalizeRepo(dir, repo, llm, budget, (done, total) => notify({ phase: "normalize", repo, done, total }));
  const dispatched = refiners.map((refiner) => ({
    refiner: refiner.name,
    ...dispatchRepo(dir, target, refiner, llm, budget, now, (observations) =>
      notify({ phase: "dispatch", repo, refiner: refiner.name, observations }),
    ),
  }));
  const report = writeReport(
    dir,
    repo,
    dispatched.map((result) => ({ refiner: result.refiner, proposals: result.proposals, watch: result.watch, stats: result.stats })),
    now,
  );
  for (const result of dispatched) {
    appendProposals(
      dir,
      result.refiner,
      result.proposals.map((proposal) => ({
        at: now.toISOString(),
        title: proposal.title,
        change: proposal.change,
        groups: proposal.groups.map((group) => group.id),
        files: [...new Set(proposal.options.flatMap((option) => option.files))],
        delivery: deliveryOf(proposal.options),
        risky: proposal.risky,
        loosens_approval: proposal.loosensApproval,
        options: proposal.options,
        workdir: result.workdir,
      })),
    );
    if (result.registry !== null) {
      writeRegistry(dir, result.refiner, result.registry);
    }
    if (result.advanceTo !== null) {
      markDispatched(dir, result.refiner, result.advanceTo);
    }
  }
  return { repo, normalize: normalized, dispatch: dispatched, report };
}

function listRepoDirs(home: string): { dir: string; repo: string }[] {
  if (!existsSync(home)) {
    return [];
  }
  return readdirSync(home, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name !== UNKNOWN_REPO_DIR && entry.name !== USER_DIR)
    .flatMap((entry) => {
      const dir = join(home, entry.name);
      const times = [join(dir, "candidates.jsonl"), observationsFile(dir)]
        .filter((file) => existsSync(file))
        .map((file) => statSync(file).mtimeMs);
      return times.length === 0 ? [] : [{ dir, repo: entry.name.replace("__", "/"), modifiedAt: Math.max(...times) }];
    })
    .toSorted((a, b) => b.modifiedAt - a.modifiedAt)
    .map(({ dir, repo }) => ({ dir, repo }));
}
