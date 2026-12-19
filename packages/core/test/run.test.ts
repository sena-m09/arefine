import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { z } from "zod";
import type { GitHub, ItemState } from "../src/github/gh.ts";
import type { Llm, LlmRequest, LlmResult } from "../src/llm/claude.ts";
import { BUILTIN_REFINERS_DIR } from "../src/pipeline/refiners.ts";
import { run } from "../src/pipeline/run.ts";
import type { RunOptions, RunProgress } from "../src/pipeline/run.ts";

const PromptCandidates = z.array(
  z.object({ id: z.string(), text: z.string(), context: z.object({ next: z.string().nullable() }).nullable() }),
);
const ObservationLine = z.object({
  id: z.string(),
  summary: z.string(),
  source: z.string(),
  stated_as_rule: z.boolean(),
  risk_kind: z.string().nullable(),
  landed: z.string(),
  scope: z.string().nullable(),
  invocations: z.unknown().optional(),
});

type Outcome = "ok" | "fail";

const NOW = new Date(2026, 10, 6, 9, 30);
const RUN_AT = NOW.toISOString();

function setup(options: { config?: string; costUsd?: number; judge?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), "arefine-run-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, "home");
  const repoDir = join(home, "acme__widget");
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(join(root, "claude", "projects"), { recursive: true });

  const refinersDir = join(root, "refiners");
  const sample = join(refinersDir, "sample");
  mkdirSync(sample, { recursive: true });
  writeFileSync(
    join(sample, "refiner.yaml"),
    `name: sample\ndescription: テスト用の観点\ninputs: [claude-session]\ndefault_enabled: false\n${options.judge ?? ""}`,
  );
  writeFileSync(join(sample, "SKILL.md"), "# テスト用の観点\n");
  writeFileSync(join(home, "config.yaml"), options.config ?? "refiners:\n  sample:\n    enabled: true\n");

  const calls: LlmRequest[] = [];
  const outcomes: Outcome[] = [];
  const groupings: Group[] = [];
  const refines: Refine[] = [];
  const costUsd = options.costUsd ?? 0.01;
  const issues: { target: string; title: string; body: string }[] = [];
  const states = new Map<number, ItemState>();
  const github: GitHub = {
    openCount: () => ({ ok: true, value: 0 }),
    createIssue: (target, _account, issue) => {
      issues.push({ target, ...issue });
      return { ok: true, value: { number: issues.length, url: `https://github.com/${target}/issues/${issues.length}` } };
    },
    state: (_target, _account, { number }) => ({ ok: true, value: states.get(number) ?? "open" }),
    remote: () => ({ ok: false, error: "PR は出さない" }),
    findPullRequest: () => ({ ok: true, value: null }),
    createPullRequest: () => ({ ok: false, error: "PR は出さない" }),
  };
  const llm: Llm = (request): LlmResult => {
    calls.push(request);
    if (outcomes.shift() === "fail") {
      return { ok: false, error: "API が落ちています", costUsd: 0 };
    }
    if (isNormalize(request)) {
      const candidates = PromptCandidates.parse(JSON.parse(request.prompt));
      return {
        ok: true,
        costUsd,
        output: {
          observations: candidates
            .filter((candidate) => candidate.text.endsWith("ないで"))
            .map((candidate) => ({
              candidate_id: candidate.id,
              summary: candidate.text,
              stated_as_rule: candidate.text.startsWith("今後は"),
              risk_kind: candidate.text.includes("force push") ? "data-loss" : null,
              landed: candidate.context?.next?.includes("まだ") === true ? "no" : "yes",
              scope: candidate.text.startsWith("報告") ? "user" : "project",
            })),
        },
      };
    }
    if (isGrouping(request)) {
      const group = groupings.shift() ?? groupBySummary;
      return { ok: true, costUsd, output: group(parseGroupingPrompt(request.prompt)) };
    }
    const refine = refines.shift() ?? proposeForAdded;
    return { ok: true, costUsd, output: refine(parseRefinerPrompt(request.prompt)) };
  };

  const runEnv = { AREFINE_HOME: home, CLAUDE_CONFIG_DIR: join(root, "claude") };
  const dirOf = (repo: string) => join(home, repo.replace("/", "__"));
  const addCandidatesTo = (repo: string, ...texts: string[]) => {
    mkdirSync(dirOf(repo), { recursive: true });
    writeFileSync(
      join(dirOf(repo), "candidates.jsonl"),
      texts
          .map((text) =>
            JSON.stringify({
              id: `c-${text}`,
              kind: "prompt",
              at: "2026-11-01T10:00:00.000Z",
              source: "claude-session",
              repo,
              cwd: "/home/user/example",
              text,
              ref: { session: "s-1", log: "/home/user/.claude/projects/example/s-1.jsonl" },
            }),
          )
          .map((line) => `${line}\n`)
          .join(""),
      { flag: "a" },
    );
  };

  const addObservations = (...observations: { id: string; summary: string; session?: string; landed?: string }[]) => {
    writeFileSync(
      join(repoDir, "observations.jsonl"),
      observations
        .map(({ session = "s-1", ...observation }) =>
          JSON.stringify({
            ...observation,
            at: "2026-11-01T10:00:00.000Z",
            source: "claude-session",
            repo: "acme/widget",
            cwd: "/home/user/example",
            ref: { candidate: null, session, log: null },
          }),
        )
        .map((line) => `${line}\n`)
        .join(""),
      { flag: "a" },
    );
  };

  return {
    home,
    repoDir,
    calls,
    failNext: (...next: Outcome[]) => outcomes.push(...next),
    groupNext: (...next: Group[]) => groupings.push(...next),
    refineNext: (...next: Refine[]) => refines.push(...next),
    addObservations,
    groupingInputs: () => calls.filter(isGrouping).map((call) => parseGroupingPrompt(call.prompt)),
    refinerInputs: () =>
      calls.filter((call) => !isNormalize(call) && !isGrouping(call)).map((call) => parseRefinerPrompt(call.prompt)),
    registry: () => RegistryFile.parse(JSON.parse(readFileSync(join(repoDir, "refiners", "sample", "registry.json"), "utf8"))),
    addCandidatesTo,
    addCandidates: (...texts: string[]) => addCandidatesTo("acme/widget", ...texts),
    observations: (repo = "acme/widget") =>
      existsSync(join(dirOf(repo), "observations.jsonl"))
        ? readFileSync(join(dirOf(repo), "observations.jsonl"), "utf8")
            .trim()
            .split("\n")
            .map((line) => ObservationLine.parse(JSON.parse(line)))
        : [],
    reports: () =>
      existsSync(join(repoDir, "reports")) ? readdirSync(join(repoDir, "reports")).filter((name) => name.endsWith(".md")) : [],
    readReport: (name: string) => readFileSync(join(repoDir, "reports", name), "utf8"),
    issues,
    closeIssue: (number: number, state: ItemState) => states.set(number, state),
    run: (options: Partial<RunOptions> = {}) =>
      run(runEnv, { llm, github, now: NOW, builtinRefinersDir: refinersDir, ...options }),
  };
}

function isNormalize(request: LlmRequest): boolean {
  return JSON.stringify(request.schema).includes('"observations"');
}

function isGrouping(request: LlmRequest): boolean {
  return JSON.stringify(request.schema).includes('"assignments"');
}

const GroupingGroup = z.object({ id: z.string(), summary: z.string(), count: z.number() });
const GroupingObservation = z.object({ key: z.string(), summary: z.string() });
type GroupingInput = { groups: z.infer<typeof GroupingGroup>[]; observations: z.infer<typeof GroupingObservation>[] };
type GroupingReply = {
  new_groups: { key: string; summary: string }[];
  assignments: { observation: string; group: string }[];
};
type Group = (input: GroupingInput) => GroupingReply;

const RefinerGroup = z.object({
  id: z.string(),
  count: z.number(),
  added: z.number(),
  due: z.boolean(),
  landed: z.object({ yes: z.number(), no: z.number(), unknown: z.number() }),
  risk_kinds: z.object({ "data-loss": z.number(), leak: z.number(), outbound: z.number() }),
  state: z.unknown().optional(),
});
const RefinerObservation = z.object({
  group: z.string(),
  summary: z.string(),
  stated_as_rule: z.boolean(),
  risk_kind: z.string().nullable(),
  landed: z.string(),
  cwd: z.string(),
  invocations: z.unknown().optional(),
});
type RefinerInput = { groups: z.infer<typeof RefinerGroup>[]; observations: z.infer<typeof RefinerObservation>[] };
type RefinerReply = {
  judgments: { group: string; trackable: boolean; state: Record<string, unknown> }[];
  resolved: string[];
  proposals: { title: string; groups: string[]; change: string; options: { label: string; change: string; files: string[] }[]; loosens_approval: boolean }[];
};
type Refine = (input: RefinerInput) => RefinerReply;

const RegistryFile = z.object({
  groups: z.array(
    z.object({
      id: z.string(),
      observation_ids: z.array(z.string()),
      judged_at: z.string().nullable(),
      count_at_judgment: z.number().nullable(),
      resolved_at: z.string().nullable(),
      state: z.unknown(),
    }),
  ),
  unassigned: z.array(z.string()),
});

function jsonLines(prompt: string, prefix: string): unknown[] {
  return prompt
    .split("\n")
    .filter((line) => line.startsWith(prefix))
    .map((line): unknown => JSON.parse(line));
}

function parseGroupingPrompt(prompt: string): GroupingInput {
  return {
    groups: jsonLines(prompt, '{"id":').map((line) => GroupingGroup.parse(line)),
    observations: jsonLines(prompt, '{"key":').map((line) => GroupingObservation.parse(line)),
  };
}

function parseRefinerPrompt(prompt: string): RefinerInput {
  return {
    groups: jsonLines(prompt, '{"id":').map((line) => RefinerGroup.parse(line)),
    observations: jsonLines(prompt, '{"group":').map((line) => RefinerObservation.parse(line)),
  };
}

function groupBySummary({ groups, observations }: GroupingInput): GroupingReply {
  const newGroups = [...new Set(observations.map((observation) => observation.summary))]
    .filter((summary) => !groups.some((group) => group.summary === summary))
    .map((summary, i) => ({ key: `n${i + 1}`, summary }));
  const groupOf = (summary: string) =>
    groups.find((group) => group.summary === summary)?.id ?? newGroups.find((group) => group.summary === summary)?.key ?? "";
  return {
    new_groups: newGroups,
    assignments: observations.map((observation) => ({ observation: observation.key, group: groupOf(observation.summary) })),
  };
}

function proposeForAdded({ groups }: RefinerInput): RefinerReply {
  return {
    judgments: [],
    resolved: [],
    proposals: [
      {
        title: "fetch を lint で止める",
        groups: groups.filter((group) => group.added > 0).map((group) => group.id),
        change: "fetch を直接呼ぶ指示が 3 件",
        options: [{ label: "no-restricted-globals", change: "no-restricted-globals で止める", files: ["/home/user/example/.oxlintrc.json"] }],
        loosens_approval: false,
      },
    ],
  };
}

describe("arefine run", () => {
  test("修正指示だけを observation にし、観点の提案を日付ごとのレポートに書く", () => {
    const { addCandidates, observations, reports, readReport, run } = setup();
    addCandidates("fetch を直接呼ばないで", "ありがとう");

    run();

    expect(observations().map((observation) => observation.summary)).toEqual(["fetch を直接呼ばないで"]);
    expect(reports()).toEqual(["2026-11-06.md"]);
    expect(readReport("2026-11-06.md")).toContain("### fetch を lint で止める");
    expect(readReport("2026-11-06.md")).toContain("`obs_c-fetch を直接呼ばないで_1`");
  });

  test("発話は 1 件ずつ LLM に渡し、ほかの発話と並べて比べさせない", () => {
    const { addCandidates, calls, run } = setup();
    addCandidates("fetch を直接呼ばないで", "ありがとう", "any を使わないで");

    run();

    expect(
      calls
        .filter(isNormalize)
        .map((call) => PromptCandidates.parse(JSON.parse(call.prompt)).map((candidate) => candidate.text)),
    ).toEqual([["fetch を直接呼ばないで"], ["ありがとう"], ["any を使わないで"]]);
  });

  test("今後のルールとして言い切った指示には、observation に印を付ける", () => {
    const { addCandidates, observations, run } = setup();
    addCandidates("今後は fetch を直接呼ばないで", "any を使わないで");

    run();

    expect(observations().map(({ summary, stated_as_rule }) => ({ summary, stated_as_rule }))).toEqual([
      { summary: "今後は fetch を直接呼ばないで", stated_as_rule: true },
      { summary: "any を使わないで", stated_as_rule: false },
    ]);
  });

  test("取り返しのつかない操作につながる指示には、observation にその種類を残す", () => {
    const { addCandidates, observations, run } = setup();
    addCandidates("共有のブランチに force push しないで", "any を使わないで");

    run();

    expect(observations().map(({ summary, risk_kind }) => ({ summary, risk_kind }))).toEqual([
      { summary: "共有のブランチに force push しないで", risk_kind: "data-loss" },
      { summary: "any を使わないで", risk_kind: null },
    ]);
  });

  test("observation には、指示がどのリポジトリでも通用するか、そのリポジトリでだけ通用するかを残し、そのリポジトリでだけ通用する指示をリポジトリの観点に渡す", () => {
    const { addCandidates, observations, refinerInputs, run } = setup();
    addCandidates("any を使わないで", "報告に表を使わないで");

    run();

    expect(observations().map(({ summary, scope }) => ({ summary, scope }))).toEqual([
      { summary: "any を使わないで", scope: "project" },
      { summary: "報告に表を使わないで", scope: "user" },
    ]);
    expect(refinerInputs()[0]?.observations.map(({ summary }) => summary)).toEqual(["any を使わないで"]);
  });

  test("観点には、前の実行で入った observation も含めて、まとまりの訂正が通ったかと取り返しのつかない操作の種類を件数で渡す", () => {
    const { addCandidates, addObservations, refinerInputs, run } = setup();
    addObservations({ id: "obs_old", summary: "共有のブランチに force push しないで", landed: "no" });
    run();
    addCandidates("共有のブランチに force push しないで");

    run();

    expect(refinerInputs().at(-1)?.groups.map(({ id, landed, risk_kinds }) => ({ id, landed, risk_kinds }))).toEqual([
      { id: "I-001", landed: { yes: 0, no: 1, unknown: 1 }, risk_kinds: { "data-loss": 1, leak: 0, outbound: 0 } },
    ]);
  });

  test("観点には、どのフォルダで作業していたときの指示かも observation ごとに渡す", () => {
    const { addCandidates, refinerInputs, run } = setup();
    addCandidates("any を使わないで");

    run();

    expect(refinerInputs()[0]?.observations.map(({ summary, cwd }) => ({ summary, cwd }))).toEqual([
      { summary: "any を使わないで", cwd: "/home/user/example" },
    ]);
  });

  test("発話のときに動いていた skill / agent を observation に写し、記録のない以前の候補では null にする", () => {
    const { repoDir, addCandidates, observations, run } = setup();
    addCandidates("any を使わないで");
    writeFileSync(
      join(repoDir, "candidates.jsonl"),
      `${JSON.stringify({
        id: "c-skill",
        kind: "prompt",
        at: "2026-11-01T10:00:00.000Z",
        source: "claude-session",
        repo: "acme/widget",
        cwd: "/home/user/example",
        text: "fetch を直接呼ばないで",
        ref: { session: "s-1", log: "/home/user/.claude/projects/example/s-1.jsonl" },
        invocations: {
          active: [{ kind: "skill", name: "build", dir: "/home/user/example/.claude/skills/build" }],
          recent: [
            { kind: "skill", name: "build", dir: "/home/user/example/.claude/skills/build" },
            { kind: "agent", name: "Explore", dir: null },
          ],
        },
      })}\n`,
      { flag: "a" },
    );

    run();

    expect(observations().map(({ summary, invocations }) => ({ summary, invocations }))).toEqual([
      { summary: "any を使わないで", invocations: null },
      {
        summary: "fetch を直接呼ばないで",
        invocations: {
          active: [{ kind: "skill", name: "build", dir: "/home/user/example/.claude/skills/build" }],
          recent: [
            { kind: "skill", name: "build", dir: "/home/user/example/.claude/skills/build" },
            { kind: "agent", name: "Explore", dir: null },
          ],
        },
      },
    ]);
  });

  test("発話の前後のやり取りを LLM に渡し、記録のない以前の候補には前後がないことを伝える", () => {
    const { repoDir, addCandidates, calls, run } = setup();
    addCandidates("any を使わないで");
    writeFileSync(
      join(repoDir, "candidates.jsonl"),
      `${JSON.stringify({
        id: "c-context",
        kind: "prompt",
        at: "2026-11-01T10:00:00.000Z",
        source: "claude-session",
        repo: "acme/widget",
        cwd: "/home/user/example",
        text: "待って",
        ref: { session: "s-1", log: "/home/user/.claude/projects/example/s-1.jsonl" },
        context: {
          before: "feature/login を push し直します。",
          commands: ["git push --force origin feature/login"],
          after: "force push を取りやめました。",
          next: "テストも直して",
        },
      })}\n`,
      { flag: "a" },
    );

    run();

    expect(calls.filter(isNormalize).map((call): unknown => JSON.parse(call.prompt))).toEqual([
      [{ id: "c-any を使わないで", kind: "prompt", text: "any を使わないで", context: null }],
      [
        {
          id: "c-context",
          kind: "prompt",
          text: "待って",
          context: {
            before: "feature/login を push し直します。",
            commands: ["git push --force origin feature/login"],
            after: "force push を取りやめました。",
            next: "テストも直して",
          },
        },
      ],
    ]);
  });

  test("訂正が通ったかを observation に残し、次の発話がない候補・AI が返事をする前に人が送り直した候補・前後の記録がない候補は分からないとする", () => {
    const { repoDir, addCandidates, observations, run } = setup();
    addCandidates("fetch を直接呼ばないで");
    const candidate = {
      kind: "prompt",
      at: "2026-11-01T10:00:00.000Z",
      source: "claude-session",
      repo: "acme/widget",
      cwd: "/home/user/example",
      ref: { session: "s-1", log: "/home/user/.claude/projects/example/s-1.jsonl" },
    };
    writeFileSync(
      join(repoDir, "candidates.jsonl"),
      [
        {
          ...candidate,
          id: "c-landed",
          text: "any を使わないで",
          context: { before: "型を any にしました。", commands: [], after: "unknown に直しました。", next: "次は一覧画面" },
        },
        {
          ...candidate,
          id: "c-repeated",
          text: "enum を使わないで",
          context: { before: "enum で定義しました。", commands: [], after: "直しました。", next: "まだ enum が残ってる" },
        },
        {
          ...candidate,
          id: "c-last",
          text: "namespace を使わないで",
          context: { before: "namespace でまとめました。", commands: [], after: "直しました。", next: null },
        },
        {
          ...candidate,
          id: "c-resent",
          text: "var を使わないで",
          context: { before: "var で宣言しました。", commands: [], after: "", next: "var を使わないで。const にして" },
        },
      ]
        .map((line) => `${JSON.stringify(line)}\n`)
        .join(""),
      { flag: "a" },
    );

    run();

    expect(observations().map(({ summary, landed }) => ({ summary, landed }))).toEqual([
      { summary: "fetch を直接呼ばないで", landed: "unknown" },
      { summary: "any を使わないで", landed: "yes" },
      { summary: "enum を使わないで", landed: "no" },
      { summary: "namespace を使わないで", landed: "unknown" },
      { summary: "var を使わないで", landed: "unknown" },
    ]);
  });

  test("印を持たない以前の observation も、言い切っておらず取り返しのつく、通ったかも分からない指示として、リポジトリの観点に渡す", () => {
    const { repoDir, addCandidates, refinerInputs, readReport, run } = setup();
    addCandidates("ありがとう");
    const observation = {
      at: "2026-11-01T10:00:00.000Z",
      source: "claude-session",
      repo: "acme/widget",
      cwd: "/home/user/example",
      guidance_id: null,
      summary: "fetch を直接呼ばない",
      ref: { candidate: "c-1", session: "s-1", log: "/home/user/.claude/projects/example/s-1.jsonl" },
    };
    writeFileSync(
      join(repoDir, "observations.jsonl"),
      [
        { ...observation, id: "obs_old_1" },
        { ...observation, id: "obs_new_1", stated_as_rule: true, risk_kind: "outbound", landed: "no" },
      ]
        .map((line) => `${JSON.stringify(line)}\n`)
        .join(""),
    );

    run();

    expect(
      refinerInputs()
        .at(-1)
        ?.observations.map(({ stated_as_rule, risk_kind, landed }) => ({ stated_as_rule, risk_kind, landed })),
    ).toEqual([
      { stated_as_rule: false, risk_kind: null, landed: "unknown" },
      { stated_as_rule: true, risk_kind: "outbound", landed: "no" },
    ]);
    expect(readReport("2026-11-06.md")).toContain("`obs_old_1`");
  });

  test("もう一度実行しても、処理済みの候補と observation を LLM に渡し直さず、observation も増えない", () => {
    const { addCandidates, observations, calls, run } = setup();
    addCandidates("fetch を直接呼ばないで");
    run();
    const callsAfterFirstRun = calls.length;

    run();

    expect(calls).toHaveLength(callsAfterFirstRun);
    expect(observations()).toHaveLength(1);
  });

  test("LLM の呼び出しに失敗したら、候補を処理済みにせず、次の実行でやり直す", () => {
    const { addCandidates, observations, failNext, run } = setup();
    addCandidates("fetch を直接呼ばないで");
    failNext("fail");

    const failed = run();
    expect(failed.repos[0]?.normalize.error).toContain("API が落ちています");
    expect(observations()).toEqual([]);

    run();
    expect(observations().map((observation) => observation.summary)).toEqual(["fetch を直接呼ばないで"]);
  });

  test("途中の発話で LLM の呼び出しに失敗したら、そこまでの修正指示は残し、次の実行で失敗した発話から続ける", () => {
    const { addCandidates, observations, calls, failNext, run } = setup();
    addCandidates("fetch を直接呼ばないで", "any を使わないで", "let を使わないで");
    failNext("ok", "fail");

    const failed = run();
    expect(failed.repos[0]?.normalize.pending).toBe(2);
    expect(observations().map((observation) => observation.summary)).toEqual(["fetch を直接呼ばないで"]);
    const normalizeCallsAfterFirstRun = calls.filter(isNormalize).length;

    run();
    expect(observations().map((observation) => observation.summary)).toEqual([
      "fetch を直接呼ばないで",
      "any を使わないで",
      "let を使わないで",
    ]);
    expect(calls.filter(isNormalize)).toHaveLength(normalizeCallsAfterFirstRun + 2);
  });

  test("観点の実行に失敗したら、レポートを書かず、次の実行で同じ observation から提案を出す", () => {
    const { addCandidates, reports, failNext, run } = setup();
    addCandidates("fetch を直接呼ばないで");
    failNext("ok", "fail");

    run();
    expect(reports()).toEqual([]);

    run();
    expect(reports()).toEqual(["2026-11-06.md"]);
  });

  test("費用の上限に達したら、残りの候補を次の実行に回す", () => {
    const { addCandidates, observations, run } = setup({
      config: "budget_usd: 0.02\nrefiners:\n  sample:\n    enabled: true\n",
    });
    addCandidates(...Array.from({ length: 5 }, (_, i) => `${i} 番目を直接呼ばないで`));

    const first = run();
    expect(first.spentUsd).toBeGreaterThanOrEqual(0.02);
    expect(first.repos[0]?.normalize.pending).toBe(3);
    expect(observations()).toHaveLength(2);

    run();
    expect(observations()).toHaveLength(4);
  });

  test("処理の進み具合を、ログの読み込み・修正指示の拾い出し・観点の実行の順に知らせる", () => {
    const { addCandidates, run } = setup();
    addCandidates(...Array.from({ length: 25 }, (_, i) => `${i} 番目を直接呼ばないで`));
    const progress: RunProgress[] = [];

    run({ onProgress: (event) => progress.push(event) });

    expect(progress).toEqual([
      { phase: "collect" },
      { phase: "normalize", repo: "acme/widget", done: 0, total: 25 },
      { phase: "normalize", repo: "acme/widget", done: 20, total: 25 },
      { phase: "dispatch", repo: "acme/widget", refiner: "sample", observations: 25 },
    ]);
  });

  test("リポジトリを指定すると、そのリポジトリの候補だけを処理する", () => {
    const { addCandidates, addCandidatesTo, observations, run } = setup();
    addCandidates("fetch を直接呼ばないで");
    addCandidatesTo("acme/gadget", "any を使わないで");

    run({ repo: "acme/gadget" });

    expect(observations("acme/gadget").map((observation) => observation.summary)).toEqual(["any を使わないで"]);
    expect(observations("acme/widget")).toEqual([]);
  });

  test("指定したリポジトリでの会話がなければ、LLM を呼ばずに会話のあるリポジトリを示して止める", () => {
    const { addCandidates, addCandidatesTo, calls, run } = setup();
    addCandidates("fetch を直接呼ばないで");
    addCandidatesTo("acme/gadget", "any を使わないで");

    const summary = run({ repo: "acme/widgte" });

    expect(summary.repoNotFound).toEqual({ requested: "acme/widgte", known: ["acme/gadget", "acme/widget"] });
    expect(calls).toEqual([]);
  });

  test("観点を有効にしていなければ、LLM を呼ばずに止める", () => {
    const { addCandidates, calls, run } = setup({ config: "refiners: {}\n" });
    addCandidates("fetch を直接呼ばないで");

    const summary = run();

    expect(summary.refiners).toEqual([]);
    expect(calls).toEqual([]);
  });

  test("ユーザー単位の観点を有効にしていなければ、リポジトリが分からない会話の候補は LLM に渡さない", () => {
    const { home, calls, run } = setup();
    const unknownDir = join(home, "_unknown");
    mkdirSync(unknownDir);
    writeFileSync(join(unknownDir, "candidates.jsonl"), `${JSON.stringify({ id: "x", text: "直接呼ばないで" })}\n`);

    run();

    expect(calls).toEqual([]);
  });

  test("同梱の prevent 観点は、config.yaml で有効にすると読み込める", () => {
    const { addCandidates, reports, run } = setup({ config: "refiners:\n  prevent:\n    enabled: true\n" });
    addCandidates("fetch を直接呼ばないで");

    const summary = run({ builtinRefinersDir: BUILTIN_REFINERS_DIR });

    expect(summary.refiners).toEqual(["prevent"]);
    expect(reports()).toEqual(["2026-11-06.md"]);
  });

  test("名前が変わった観点を以前の名前で有効にしていたら、観点を動かさずに新しい名前を示す", () => {
    const { addCandidates, calls, run } = setup({ config: "refiners:\n  lint:\n    enabled: true\n" });
    addCandidates("fetch を直接呼ばないで");

    const summary = run({ builtinRefinersDir: BUILTIN_REFINERS_DIR });

    expect(summary.missing).toEqual([{ name: "lint", renamedTo: "prevent" }]);
    expect(calls).toEqual([]);
  });

  test("config.yaml の書き方が違えば、どの項目かを示して止める", () => {
    const { run } = setup({ config: "budget_usd: たくさん\n" });

    expect(() => run()).toThrow(/config\.yaml の書き方が想定と違います。\n {2}budget_usd:/);
  });

  test("リポジトリごとの config.yaml で有効にした観点は、そのリポジトリでだけ動き、ほかのリポジトリの発話は LLM に渡さない", () => {
    const { repoDir, addCandidates, addCandidatesTo, observations, run } = setup({ config: "refiners: {}\n" });
    addCandidates("fetch を直接呼ばないで");
    addCandidatesTo("acme/gadget", "any を使わないで");
    writeFileSync(join(repoDir, "config.yaml"), "refiners:\n  sample:\n    enabled: true\n");

    const summary = run();

    expect(summary.repos.map(({ repo, dispatch }) => ({ repo, refiners: dispatch.map(({ refiner }) => refiner) }))).toEqual([
      { repo: "acme/widget", refiners: ["sample"] },
    ]);
    expect(observations("acme/gadget")).toEqual([]);
  });

  test("リポジトリごとの config.yaml で無効にした観点は、そのリポジトリでだけ動かない", () => {
    const { home, addCandidates, addCandidatesTo, run } = setup();
    addCandidates("fetch を直接呼ばないで");
    addCandidatesTo("acme/gadget", "any を使わないで");
    writeFileSync(join(home, "acme__gadget", "config.yaml"), "refiners:\n  sample:\n    enabled: false\n");

    const summary = run();

    expect(summary.repos.map(({ repo }) => repo)).toEqual(["acme/widget"]);
  });

  test("観点の設定値は、リポジトリごとの config.yaml に書いた項目だけをユーザー単位の値から置き換えて観点に渡す", () => {
    const { repoDir, addCandidates, calls, run } = setup({
      config: "refiners:\n  sample:\n    enabled: true\n    threshold: 3\n    rejudge_after: 5\n",
    });
    addCandidates("fetch を直接呼ばないで");
    writeFileSync(join(repoDir, "config.yaml"), "refiners:\n  sample:\n    threshold: 1\n");

    run();

    expect(calls.filter((call) => call.prompt.includes("観点の設定:")).map((call) => /観点の設定: (.*)/.exec(call.prompt)?.[1])).toEqual([
      '{"threshold":1,"rejudge_after":5}',
    ]);
  });

  test("リポジトリごとの config.yaml で足した自作の観点は、そのリポジトリでだけ読み込む", () => {
    const { home, repoDir, addCandidates, addCandidatesTo, run } = setup();
    const extra = join(home, "..", "my-refiners", "extra");
    mkdirSync(extra, { recursive: true });
    writeFileSync(join(extra, "refiner.yaml"), "name: extra\ndescription: 自作の観点\ninputs: [claude-session]\ndefault_enabled: true\n");
    writeFileSync(join(extra, "SKILL.md"), "# 自作の観点\n");
    addCandidates("fetch を直接呼ばないで");
    addCandidatesTo("acme/gadget", "any を使わないで");
    writeFileSync(join(repoDir, "config.yaml"), `custom_refiners:\n  - ${extra}\n`);

    const summary = run();

    expect(
      summary.repos.map(({ repo, dispatch }) => ({ repo, refiners: dispatch.map(({ refiner }) => refiner).toSorted() })).toSorted((a, b) => a.repo.localeCompare(b.repo)),
    ).toEqual([
      { repo: "acme/gadget", refiners: ["sample"] },
      { repo: "acme/widget", refiners: ["extra", "sample"] },
    ]);
  });

  test("include_repos でまとめたリポジトリの発話は、まとめ先の修正指示として数え、元のリポジトリでは処理しない", () => {
    const { home, addCandidatesTo, observations, run } = setup();
    addCandidatesTo("acme/workspace", "fetch を直接呼ばないで");
    addCandidatesTo("acme/app", "any を使わないで");
    writeFileSync(join(home, "acme__workspace", "config.yaml"), "include_repos:\n  - acme/app\n");

    const summary = run();

    expect(summary.repos.map(({ repo }) => repo)).toEqual(["acme/workspace"]);
    expect(observations("acme/workspace").map(({ summary: text }) => text)).toEqual(["fetch を直接呼ばないで", "any を使わないで"]);
    expect(observations("acme/app")).toEqual([]);
  });

  test("include_repos でまとめたリポジトリを --repo に指定すると、まとめ先を処理する", () => {
    const { home, addCandidatesTo, run } = setup();
    addCandidatesTo("acme/workspace", "fetch を直接呼ばないで");
    writeFileSync(join(home, "acme__workspace", "config.yaml"), "include_repos:\n  - acme/app\n");

    const summary = run({ repo: "acme/app" });

    expect(summary.repos.map(({ repo }) => repo)).toEqual(["acme/workspace"]);
  });

  test("観点の提案は、書き換えるファイル・出し方・承認を省く方向の変更か・観点が読んだ作業フォルダと一緒に記録し、次の publish で読めるようにする", () => {
    const { home, repoDir, addCandidates, run } = setup();
    const checkout = join(home, "..", "acme-workspace");
    mkdirSync(checkout);
    addCandidates("共有のブランチに force push しないで");
    writeFileSync(join(repoDir, "config.yaml"), `checkout: ${checkout}\n`);

    run();

    expect(
      readFileSync(join(repoDir, "refiners", "sample", "proposals.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((line): unknown => JSON.parse(line)),
    ).toEqual([
      {
        at: RUN_AT,
        title: "fetch を lint で止める",
        change: "fetch を直接呼ぶ指示が 3 件",
        groups: ["I-001"],
        files: ["/home/user/example/.oxlintrc.json"],
        delivery: "pr",
        risky: true,
        loosens_approval: false,
        options: [{ label: "no-restricted-globals", change: "no-restricted-globals で止める", files: ["/home/user/example/.oxlintrc.json"] }],
        workdir: checkout,
      },
    ]);
  });

  test("リポジトリごとの config.yaml に checkout を書くと、観点にはそのフォルダを作業フォルダとして読ませる", () => {
    const { home, repoDir, addCandidates, calls, run } = setup();
    const checkout = join(home, "..", "acme-workspace");
    mkdirSync(checkout);
    addCandidates("fetch を直接呼ばないで");
    writeFileSync(join(repoDir, "config.yaml"), `checkout: ${checkout}\n`);

    run();

    expect(
      calls.filter((call) => call.prompt.includes("作業フォルダ:")).map((call) => ({ cwd: call.cwd, line: /作業フォルダ: (.*)/.exec(call.prompt)?.[1] })),
    ).toEqual([{ cwd: checkout, line: checkout }]);
  });

  test("リポジトリごとの config.yaml に propose_to を書くと、観点にはそのフォルダを提案の置き場として伝える", () => {
    const { home, repoDir, addCandidates, calls, run } = setup();
    const checkout = join(home, "..", "acme-workspace");
    const plugin = join(checkout, "repos", "personal-plugin");
    mkdirSync(plugin, { recursive: true });
    addCandidates("fetch を直接呼ばないで");
    writeFileSync(join(repoDir, "config.yaml"), `checkout: ${checkout}\npropose_to: ${plugin}\n`);

    run();

    expect(calls.flatMap((call) => /提案の置き場: (.*)/.exec(call.prompt)?.[1] ?? [])).toEqual([plugin]);
  });

  test("リポジトリごとの config.yaml の checkout のフォルダがなければ、どの項目かを示して止める", () => {
    const { repoDir, addCandidates, calls, run } = setup();
    addCandidates("fetch を直接呼ばないで");
    writeFileSync(join(repoDir, "config.yaml"), "checkout: /home/user/no-such-folder\n");

    expect(() => run()).toThrow(/acme__widget\/config\.yaml の書き方が想定と違います。\n {2}checkout: フォルダが見つかりません/);
    expect(calls).toEqual([]);
  });

  test("リポジトリごとの config.yaml に、実行全体でしか決められない設定を書けば、どの設定かを示して止める", () => {
    const { repoDir, addCandidates, calls, run } = setup();
    addCandidates("fetch を直接呼ばないで");
    writeFileSync(join(repoDir, "config.yaml"), "budget_usd: 5\nrefiners:\n  sample:\n    enabled: true\n");

    expect(() => run()).toThrow(/acme__widget\/config\.yaml の書き方が想定と違います。\n.*budget_usd はユーザー単位の config\.yaml に書いてください/);
    expect(calls).toEqual([]);
  });
});

describe("実行をまたいだ指示のまとまり", () => {
  test("前の実行と同じ指示は同じまとまりに足し、件数を実行をまたいで数える", () => {
    const { addObservations, groupingInputs, refinerInputs, registry, run } = setup();
    addObservations({ id: "obs_a", summary: "fetch を直接呼ばない" });
    run();
    addObservations({ id: "obs_b", summary: "fetch を直接呼ばない" });

    run();

    expect(groupingInputs().at(-1)?.groups.map(({ id, count }) => ({ id, count }))).toEqual([{ id: "I-001", count: 1 }]);
    expect(refinerInputs().at(-1)?.groups.map(({ id, count, added }) => ({ id, count, added }))).toEqual([
      { id: "I-001", count: 2, added: 1 },
    ]);
    expect(registry().groups.map(({ id, observation_ids }) => ({ id, observation_ids }))).toEqual([
      { id: "I-001", observation_ids: ["obs_a", "obs_b"] },
    ]);
  });

  test("提案の根拠には、前の実行で同じまとまりに入れた observation も載せる", () => {
    const { addObservations, readReport, run } = setup();
    addObservations({ id: "obs_a", summary: "fetch を直接呼ばない" });
    run();
    addObservations({ id: "obs_b", summary: "fetch を直接呼ばない" });

    run();

    expect(readReport("2026-11-06.md")).toContain("根拠: I-001 の 2 件・1 セッション（`obs_a`, `obs_b`）");
  });

  test("提案の根拠には、まとまりの件数が何セッションにまたがるかを載せる", () => {
    const { addObservations, readReport, run } = setup();
    addObservations(
      { id: "obs_a", summary: "fetch を直接呼ばない", session: "s-1" },
      { id: "obs_b", summary: "fetch を直接呼ばない", session: "s-1" },
      { id: "obs_c", summary: "fetch を直接呼ばない", session: "s-2" },
    );

    run();

    expect(readReport("2026-11-06.md")).toContain("根拠: I-001 の 3 件・2 セッション（`obs_a`, `obs_b`, `obs_c`）");
  });

  test("振り分けには observation の id でなく短い key を渡し、まとまりには元の id で残す", () => {
    const { addObservations, groupingInputs, registry, run } = setup();
    addObservations({ id: "obs_長い_id_1", summary: "fetch を直接呼ばない" });

    run();

    expect(groupingInputs()[0]?.observations).toEqual([{ key: "o1", summary: "fetch を直接呼ばない" }]);
    expect(registry().groups[0]?.observation_ids).toEqual(["obs_長い_id_1"]);
  });

  test("振り分けられなかった observation は観点に渡さず、次の実行でもう一度振り分ける", () => {
    const { addObservations, groupNext, groupingInputs, refinerInputs, registry, run } = setup();
    addObservations({ id: "obs_a", summary: "fetch を直接呼ばない" }, { id: "obs_b", summary: "any を使わない" });
    groupNext((input) => {
      const reply = groupBySummary(input);
      return { ...reply, assignments: [...reply.assignments.slice(0, 1), { observation: "o9", group: "n2" }] };
    });
    run();
    expect(refinerInputs()[0]?.observations.map(({ summary }) => summary)).toEqual(["fetch を直接呼ばない"]);
    expect(registry().unassigned).toEqual(["obs_b"]);

    run();

    expect(groupingInputs().at(-1)?.observations.map(({ summary }) => summary)).toEqual(["any を使わない"]);
    expect(registry().groups.flatMap(({ observation_ids }) => observation_ids)).toEqual(["obs_a", "obs_b"]);
    expect(registry().unassigned).toEqual([]);
  });

  test("どの observation も振り分けられなければ、観点を呼ばずに次の実行へ回す", () => {
    const { addObservations, groupNext, refinerInputs, registry, run } = setup();
    addObservations({ id: "obs_a", summary: "fetch を直接呼ばない" });
    groupNext(() => ({ new_groups: [], assignments: [] }));

    run();

    expect(refinerInputs()).toEqual([]);
    expect(registry().unassigned).toEqual(["obs_a"]);
  });

  test("観点には、判定に回るまとまりと、判定済みのまとまりだけを渡す", () => {
    const { addObservations, refineNext, refinerInputs, run } = setup();
    addObservations({ id: "obs_a", summary: "fetch を直接呼ばない" }, { id: "obs_b", summary: "any を使わない" });
    refineNext((input) => ({
      ...proposeForAdded(input),
      judgments: [{ group: "I-001", trackable: false, state: {} }],
    }));
    run();
    addObservations({ id: "obs_c", summary: "enum を使わない" });

    run();

    expect(refinerInputs().at(-1)?.groups.map(({ id }) => id)).toEqual(["I-001", "I-003"]);
  });

  test("まとまりの件数が refiner.yaml の threshold に届くまでは観点を呼ばず、届いた実行で判定させる", () => {
    const { addObservations, refinerInputs, run } = setup({ judge: "judge:\n  threshold: 3\n" });
    addObservations({ id: "obs_a", summary: "fetch を直接呼ばない" });
    run();
    addObservations({ id: "obs_b", summary: "fetch を直接呼ばない" });
    run();
    expect(refinerInputs()).toEqual([]);
    addObservations({ id: "obs_c", summary: "fetch を直接呼ばない" });

    run();

    expect(refinerInputs().map(({ groups }) => groups.map(({ id, count, due }) => ({ id, count, due })))).toEqual([
      [{ id: "I-001", count: 3, due: true }],
    ]);
  });

  test("判定に回らなかった指示は、観点を呼ばなかった実行でも様子を見る指示としてレポートに載せる", () => {
    const { addObservations, readReport, refinerInputs, run } = setup({ judge: "judge:\n  threshold: 3\n" });
    addObservations({ id: "obs_a", summary: "fetch を直接呼ばない", session: "s-1" }, { id: "obs_b", summary: "fetch を直接呼ばない", session: "s-2" });

    run();

    expect(refinerInputs()).toEqual([]);
    expect(readReport("2026-11-06.md")).toContain("### 様子を見る指示");
    expect(readReport("2026-11-06.md")).toContain("- I-001 fetch を直接呼ばない（2 件・2 セッション）");
  });

  test("refiner.yaml の flags に挙げた印が付いた指示は、1 件でも判定させ、ほかの指示は様子を見る指示に回す", () => {
    const { addCandidates, readReport, refinerInputs, run } = setup({
      judge: "judge:\n  threshold: 3\n  flags: [stated_as_rule, risk_kind]\n",
    });
    addCandidates("今後は fetch を直接呼ばないで", "共有のブランチに force push しないで", "any を使わないで");

    run();

    expect(refinerInputs()[0]?.observations.map(({ summary }) => summary)).toEqual([
      "今後は fetch を直接呼ばないで",
      "共有のブランチに force push しないで",
    ]);
    expect(readReport("2026-11-06.md")).toContain("- I-003 any を使わないで（1 件・1 セッション）");
  });

  test("判定済みのまとまりは、判定したときから refiner.yaml の rejudge_after 件増えた実行で判定し直させる", () => {
    const { addObservations, refineNext, refinerInputs, run } = setup({ judge: "judge:\n  rejudge_after: 2\n" });
    addObservations({ id: "obs_a", summary: "fetch を直接呼ばない" });
    refineNext((input) => ({
      ...proposeForAdded(input),
      judgments: [{ group: "I-001", trackable: false, state: {} }],
    }));
    run();
    addObservations({ id: "obs_b", summary: "fetch を直接呼ばない" });
    run();
    expect(refinerInputs()).toHaveLength(1);
    addObservations({ id: "obs_c", summary: "fetch を直接呼ばない" });

    run();

    expect(refinerInputs().at(-1)?.groups.map(({ id, count, due }) => ({ id, count, due }))).toEqual([
      { id: "I-001", count: 3, due: true },
    ]);
  });

  test("判定に回る件数は、観点の設定の threshold で変えられる", () => {
    const { addObservations, refinerInputs, run } = setup({
      config: "refiners:\n  sample:\n    enabled: true\n    threshold: 1\n",
      judge: "judge:\n  threshold: 3\n",
    });
    addObservations({ id: "obs_a", summary: "fetch を直接呼ばない" });

    run();

    expect(refinerInputs()).toHaveLength(1);
  });

  test("観点の設定の threshold が 1 以上の整数でなければ、直し方を示して止める", () => {
    const { addObservations, run } = setup({ config: "refiners:\n  sample:\n    enabled: true\n    threshold: 0\n" });
    addObservations({ id: "obs_a", summary: "fetch を直接呼ばない" });

    expect(() => run()).toThrow("観点 sample の threshold と rejudge_after は、1 以上の整数にしてください。");
  });

  test("観点の判定は中身を読まずに残し、判定の日時と件数を添えて次の実行で観点に渡す", () => {
    const { addObservations, refineNext, refinerInputs, registry, run } = setup();
    addObservations({ id: "obs_a", summary: "fetch を直接呼ばない" }, { id: "obs_b", summary: "fetch を直接呼ばない" });
    const state = { result: "existing-rule", linters: { oxlint: "1.0.0" } };
    refineNext((input) => ({
      ...proposeForAdded(input),
      judgments: [{ group: "I-001", trackable: true, state }],
    }));
    run();
    addObservations({ id: "obs_c", summary: "fetch を直接呼ばない" });

    run();

    expect(registry().groups[0]).toMatchObject({ judged_at: RUN_AT, count_at_judgment: 2, state });
    expect(refinerInputs().at(-1)?.groups[0]).toMatchObject({ id: "I-001", count: 3, state });
  });

  test("提案が取り入れられたまとまりを記録し、取り入れた割合をレポートに出す", () => {
    const { addObservations, refineNext, registry, readReport, run } = setup();
    addObservations({ id: "obs_a", summary: "fetch を直接呼ばない" });
    refineNext((input) => ({
      ...proposeForAdded(input),
      judgments: [{ group: "I-001", trackable: true, state: { rule: "no-restricted-globals" } }],
    }));
    run();
    addObservations({ id: "obs_b", summary: "any を使わない" });
    refineNext((input) => ({ ...proposeForAdded(input), resolved: ["I-001"] }));

    run();

    expect(registry().groups[0]?.resolved_at).toBe(RUN_AT);
    expect(readReport("2026-11-06.md")).toContain("取り入れたかを確かめる提案 1 件のうち、取り入れ済みは 1 件（100%）です。");
  });

  test("振り分けのあとで観点の実行に失敗したら、振り分けも残さず、次の実行でやり直す", () => {
    const { repoDir, addObservations, failNext, registry, run } = setup();
    addObservations({ id: "obs_a", summary: "fetch を直接呼ばない" });
    failNext("ok", "fail");

    run();
    expect(existsSync(join(repoDir, "refiners", "sample", "registry.json"))).toBe(false);

    run();
    expect(registry().groups[0]?.observation_ids).toEqual(["obs_a"]);
  });

  test("まとまりの記録がなければ、観点に渡し終えた observation も最初から振り分け直す", () => {
    const { repoDir, addObservations, groupingInputs, registry, run } = setup();
    addObservations({ id: "obs_a", summary: "fetch を直接呼ばない" });
    const size = readFileSync(join(repoDir, "observations.jsonl")).length;
    writeFileSync(join(repoDir, "progress.json"), JSON.stringify({ normalized: 0, dispatched: { sample: size } }));

    run();

    expect(groupingInputs().at(-1)?.observations.map(({ summary }) => summary)).toEqual(["fetch を直接呼ばない"]);
    expect(registry().groups[0]?.observation_ids).toEqual(["obs_a"]);
  });

  test("すでにまとまりに入っている observation は、読み直しても振り分け直さない", () => {
    const { repoDir, addObservations, groupingInputs, run } = setup();
    addObservations({ id: "obs_a", summary: "fetch を直接呼ばない" });
    run();
    writeFileSync(join(repoDir, "progress.json"), JSON.stringify({ normalized: 0, dispatched: { sample: 0 } }));

    run();

    expect(groupingInputs()).toHaveLength(1);
  });
});

describe("ユーザー単位の設定への提案", () => {
  test("どのリポジトリでも通用する指示は、リポジトリをまたいでユーザー単位のまとまりで数え、_user/config.yaml の threshold で判定させる", () => {
    const { home, addCandidatesTo, groupNext, calls, run } = setup({ judge: "judge:\n  threshold: 3\n" });
    addCandidatesTo("acme/widget", "報告に表を使わないで");
    addCandidatesTo("acme/gadget", "報告で表を使わないで");
    mkdirSync(join(home, "_user"));
    writeFileSync(join(home, "_user", "config.yaml"), "refiners:\n  sample:\n    enabled: true\n    threshold: 2\n");
    groupNext(({ observations }) => ({
      new_groups: [{ key: "n1", summary: "報告に表を使わない" }],
      assignments: observations.map(({ key }) => ({ observation: key, group: "n1" })),
    }));

    run();

    const refinerCalls = calls.filter((call) => call.prompt.startsWith("提案先:"));
    expect(refinerCalls.map((call) => call.prompt.split("\n")[0])).toEqual(["提案先: ユーザー単位の設定"]);
    expect(
      jsonLines(refinerCalls[0]?.prompt ?? "", '{"id":').map((line) => z.object({ count: z.number(), due: z.boolean(), repos: z.array(z.string()) }).parse(line)),
    ).toEqual([{ count: 2, due: true, repos: ["acme/gadget", "acme/widget"] }]);
    expect(readdirSync(join(home, "_user", "reports"))).toContain("2026-11-06.md");
    expect(existsSync(join(home, "acme__widget", "reports"))).toBe(false);
  });

  test("ユーザー単位の観点は、_user/config.yaml で有効にしたときだけ動き、全体の config.yaml で有効にしても動かない", () => {
    const { home, addCandidates, run } = setup();
    addCandidates("報告に表を使わないで");

    const summary = run();

    expect(summary.repos.map(({ repo }) => repo)).toEqual(["acme/widget"]);
    expect(existsSync(join(home, "_user", "observations.jsonl"))).toBe(false);
  });

  test("_user/config.yaml に checkout を書くと、ユーザー単位の観点にはそのフォルダを作業フォルダとして読ませる", () => {
    const { home, addCandidates, calls, run } = setup();
    const checkout = join(home, "..", "dotfiles");
    mkdirSync(checkout);
    addCandidates("報告に表を使わないで");
    mkdirSync(join(home, "_user"));
    writeFileSync(join(home, "_user", "config.yaml"), `refiners:\n  sample:\n    enabled: true\ncheckout: ${checkout}\n`);

    run();

    expect(calls.filter((call) => call.prompt.startsWith("提案先: ユーザー単位の設定")).map((call) => call.cwd)).toEqual([checkout]);
  });

  test("リポジトリが分からない会話の候補は、ユーザー単位の観点のあとで拾い、どのリポジトリでも通用する指示だけを次の実行からユーザー単位で数える", () => {
    const { home, addCandidatesTo, observations, run } = setup({ config: "budget_usd: 1\n" });
    addCandidatesTo("_unknown", "報告に表を使わないで", "any を使わないで");
    mkdirSync(join(home, "_user"), { recursive: true });
    writeFileSync(join(home, "_user", "config.yaml"), "refiners:\n  sample:\n    enabled: true\n");

    run();
    expect(observations("_unknown").map(({ summary }) => summary)).toEqual(["報告に表を使わないで", "any を使わないで"]);
    expect(observations("_user")).toEqual([]);

    run();
    expect(observations("_user").map(({ summary }) => summary)).toEqual(["報告に表を使わないで"]);
  });

  test("リポジトリを指定した実行では、ユーザー単位の観点も、リポジトリが分からない会話の候補も処理しない", () => {
    const { home, addCandidates, addCandidatesTo, calls, run } = setup();
    addCandidates("any を使わないで");
    addCandidatesTo("_unknown", "報告に表を使わないで");
    mkdirSync(join(home, "_user"), { recursive: true });
    writeFileSync(join(home, "_user", "config.yaml"), "refiners:\n  sample:\n    enabled: true\n");

    run({ repo: "acme/widget" });

    expect(calls.filter(isNormalize).map((call) => PromptCandidates.parse(JSON.parse(call.prompt))[0]?.text)).toEqual(["any を使わないで"]);
  });
});

describe("提案を issue として出す", () => {
  test("publish を有効にしたリポジトリでは、レポートを書いたあとに、入れ方が 3 つある提案をそのリポジトリに issue として出す", () => {
    const { home, repoDir, addCandidates, refineNext, issues, reports, run } = setup();
    const checkout = join(home, "..", "widget");
    execFileSync("git", ["init", "-q", checkout]);
    execFileSync("git", ["-C", checkout, "remote", "add", "origin", "git@github.com:acme/widget.git"]);
    writeFileSync(join(repoDir, "config.yaml"), `checkout: ${checkout}\npublish:\n  account: alice\n`);
    addCandidates("fetch を直接呼ばないで");
    refineNext((input) => ({
      ...proposeForAdded(input),
      proposals: [
        {
          title: "fetch を直接呼ばない決まりを書く",
          groups: ["I-001"],
          change: "fetch を直接呼ぶ指示が 1 件",
          options: [
            { label: "AGENTS.md", change: "AGENTS.md に書き足す", files: [join(checkout, "AGENTS.md")] },
            { label: "CLAUDE.md", change: "CLAUDE.md に書き足す", files: [join(checkout, "CLAUDE.md")] },
            { label: "rule", change: "rule を足す", files: [join(checkout, ".claude/rules/fetch.md")] },
          ],
          loosens_approval: false,
        },
      ],
    }));

    run();

    expect(reports()).toEqual(["2026-11-06.md"]);
    expect(issues.map(({ target, title }) => ({ target, title }))).toEqual([{ target: "acme/widget", title: "fetch を直接呼ばない決まりを書く" }]);
  });

  test.each([
    ["取り入れずに閉じた issue のまとまりは、指示が増えても判定し直さない", "rejected", 1],
    ["開いたままの issue のまとまりは、指示が増えれば判定し直す", "open", 2],
  ] as const)("%s", (_, state, judged) => {
    const { home, repoDir, addObservations, refineNext, refinerInputs, closeIssue, issues, run } = setup({ judge: "judge:\n  rejudge_after: 1\n" });
    const checkout = join(home, "..", "widget");
    execFileSync("git", ["init", "-q", checkout]);
    execFileSync("git", ["-C", checkout, "remote", "add", "origin", "git@github.com:acme/widget.git"]);
    writeFileSync(join(repoDir, "config.yaml"), `checkout: ${checkout}\npublish:\n  account: alice\n`);
    addObservations({ id: "obs_a", summary: "fetch を直接呼ばない" });
    refineNext((input) => ({
      ...proposeForAdded(input),
      judgments: [{ group: "I-001", trackable: false, state: {} }],
      proposals: [
        {
          title: "fetch を直接呼ばない決まりを書く",
          groups: ["I-001"],
          change: "fetch を直接呼ぶ指示が 1 件",
          options: [
            { label: "AGENTS.md", change: "AGENTS.md に書き足す", files: [join(checkout, "AGENTS.md")] },
            { label: "CLAUDE.md", change: "CLAUDE.md に書き足す", files: [join(checkout, "CLAUDE.md")] },
            { label: "rule", change: "rule を足す", files: [join(checkout, ".claude/rules/fetch.md")] },
          ],
          loosens_approval: false,
        },
      ],
    }));
    run();
    expect(issues).toHaveLength(1);
    closeIssue(1, state);
    addObservations({ id: "obs_b", summary: "fetch を直接呼ばない" });

    run();

    expect(refinerInputs()).toHaveLength(judged);
  });

  test.each([
    ["入れ方ごとに出した 2 つの PR を、どちらもマージせずに閉じたまとまりは、指示が増えても判定し直さない", "rejected", 1],
    ["入れ方ごとに出した 2 つの PR の片方だけを閉じたまとまりは、指示が増えれば判定し直す", "open", 2],
    ["入れ方ごとに出した 2 つの PR の片方をマージしたまとまりは、指示が増えれば判定し直す", "adopted", 2],
  ] as const)("%s", (_, second, judged) => {
    const { repoDir, addObservations, refineNext, refinerInputs, closeIssue, run } = setup({ judge: "judge:\n  rejudge_after: 1\n" });
    writeFileSync(join(repoDir, "config.yaml"), "publish:\n  account: alice\n");
    addObservations({ id: "obs_a", summary: "fetch を直接呼ばない" });
    refineNext((input) => ({ ...proposeForAdded(input), judgments: [{ group: "I-001", trackable: false, state: {} }], proposals: [] }));
    run();
    writeFileSync(
      join(repoDir, "refiners", "sample", "published.json"),
      JSON.stringify({
        items: [
          {
            kind: "pr",
            at: "2026-11-06T01:00:00.000Z",
            proposal: { at: "2026-11-06T00:30:00.000Z", title: "fetch を直接呼ばない決まりを書く", option: 0 },
            groups: ["I-001"],
            target: "acme/widget",
            number: 1,
            url: "https://github.com/acme/widget/pull/1",
            state: "open",
          },
          {
            kind: "pr",
            at: "2026-11-06T01:00:00.000Z",
            proposal: { at: "2026-11-06T00:30:00.000Z", title: "fetch を直接呼ばない決まりを書く", option: 1 },
            groups: ["I-001"],
            target: "acme/widget",
            number: 2,
            url: "https://github.com/acme/widget/pull/2",
            state: "open",
          },
        ],
      }),
    );
    closeIssue(1, "rejected");
    closeIssue(2, second);
    addObservations({ id: "obs_b", summary: "fetch を直接呼ばない" });

    run();

    expect(refinerInputs()).toHaveLength(judged);
  });
});
