import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { includedRepos, loadConfig, readRepoConfig, withRepoConfig } from "../config/config.ts";
import { UNKNOWN_REPO_DIR, arefineHome } from "../config/paths.ts";
import type { Llm } from "../llm/claude.ts";
import { Budget } from "./budget.ts";
import { collect } from "./collect.ts";
import type { CollectSummary } from "./collect.ts";
import { dispatchRepo, markDispatched } from "./dispatch.ts";
import type { DispatchResult } from "./dispatch.ts";
import { normalizeRepo } from "./normalize.ts";
import { observationsFile } from "./observation.ts";
import type { NormalizeResult } from "./normalize.ts";
import { BUILTIN_REFINERS_DIR, enabledRefiners } from "./refiners.ts";
import type { MissingRefiner } from "./refiners.ts";
import { appendProposals } from "./proposals.ts";
import { writeRegistry } from "./registry.ts";
import { writeReport } from "./report.ts";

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
};

export type RunProgress =
  | { phase: "collect" }
  | { phase: "normalize"; repo: string; done: number; total: number }
  | { phase: "dispatch"; repo: string; refiner: string; observations: number };

export type RunOptions = {
  llm: Llm;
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
      ...enabledRefiners(withRepoConfig(config, repoConfig), options.builtinRefinersDir ?? BUILTIN_REFINERS_DIR),
    };
  });
  const summary = (repos: RepoRun[], repoNotFound: RunSummary["repoNotFound"] = null): RunSummary => ({
    collected,
    refiners: [...new Set(targets.flatMap(({ refiners }) => refiners.map((refiner) => refiner.name)))].toSorted(),
    missing: [...new Map(targets.flatMap(({ missing }) => missing).map((entry) => [entry.name, entry])).values()].toSorted((a, b) =>
      a.name.localeCompare(b.name),
    ),
    repos,
    spentUsd: budget.spentUsd,
    budgetUsd: budget.limitUsd,
    repoNotFound,
  });
  if (options.repo !== undefined && targets.length === 0) {
    return summary([], { requested: options.repo, known: all.map(({ repo }) => repo).toSorted() });
  }

  const repos: RepoRun[] = [];
  for (const { dir, repo, checkout, refiners } of targets.filter((target) => target.refiners.length > 0)) {
    const normalized = normalizeRepo(dir, repo, options.llm, budget, (done, total) =>
      notify({ phase: "normalize", repo, done, total }),
    );
    const dispatched = refiners.map((refiner) => ({
      refiner: refiner.name,
      ...dispatchRepo(dir, repo, refiner, options.llm, budget, options.now, checkout, (observations) =>
        notify({ phase: "dispatch", repo, refiner: refiner.name, observations }),
      ),
    }));
    const report = writeReport(
      dir,
      repo,
      dispatched.map((result) => ({ refiner: result.refiner, proposals: result.proposals, watch: result.watch, stats: result.stats })),
      options.now,
    );
    for (const result of dispatched) {
      appendProposals(
        dir,
        result.refiner,
        result.proposals.map((proposal) => ({
          at: options.now.toISOString(),
          title: proposal.title,
          change: proposal.change,
          groups: proposal.groups.map((group) => group.id),
          files: proposal.files,
          delivery: proposal.delivery,
          risky: proposal.risky,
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
    repos.push({ repo, normalize: normalized, dispatch: dispatched, report });
  }
  return summary(repos);
}

function listRepoDirs(home: string): { dir: string; repo: string }[] {
  if (!existsSync(home)) {
    return [];
  }
  return readdirSync(home, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name !== UNKNOWN_REPO_DIR)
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
