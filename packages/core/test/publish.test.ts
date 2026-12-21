import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, onTestFinished, test } from "vitest";
import type { GitHub, ItemState, PullRequest } from "../src/github/gh.ts";
import type { Llm } from "../src/llm/claude.ts";
import { Budget } from "../src/pipeline/budget.ts";
import { planPublish, publish, syncPublished } from "../src/pipeline/publish.ts";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

function setup() {
  const root = mkdtempSync(join(tmpdir(), "arefine-publish-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  const app = join(workspace, "app");
  for (const [folder, origin] of [
    [workspace, "git@github.com:acme/workspace.git"],
    [app, "git@github.com:acme/app.git"],
  ] as const) {
    mkdirSync(folder, { recursive: true });
    execFileSync("git", ["init", "-q", folder]);
    execFileSync("git", ["-C", folder, "remote", "add", "origin", origin]);
  }
  writeFileSync(join(workspace, "AGENTS.md"), "# workspace\n");
  const origin = join(root, "origin.git");
  const seed = join(root, "seed");
  const identity = { GIT_AUTHOR_NAME: "alice", GIT_AUTHOR_EMAIL: "alice@example.com", GIT_COMMITTER_NAME: "alice", GIT_COMMITTER_EMAIL: "alice@example.com" };
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["clone", "-q", origin, seed], { stdio: "ignore" });
  writeFileSync(join(seed, "AGENTS.md"), "# workspace\n");
  execFileSync("git", ["-C", seed, "add", "AGENTS.md"]);
  execFileSync("git", ["-C", seed, "commit", "-q", "-m", "init"], { env: { ...process.env, ...identity } });
  execFileSync("git", ["-C", seed, "push", "-q", "origin", "main"]);
  const dirOf = (repo: string) => join(home, repo.replace("/", "__"));
  const env = { ...process.env, AREFINE_HOME: home };
  const issues: { target: string; account: string; title: string; body: string }[] = [];
  const prs: ({ target: string; account: string; url: string } & PullRequest)[] = [];
  const remoteUrl = { value: origin };
  const pushable = { value: true };
  const open = { count: 0 };
  const failures: string[] = [];
  const states = new Map<number, ItemState>();
  const github: GitHub = {
    openCount: () => ({ ok: true, value: open.count }),
    createIssue: (target, account, issue) => {
      const error = failures.shift();
      if (error !== undefined) {
        return { ok: false, error };
      }
      issues.push({ target, account, ...issue });
      return { ok: true, value: { number: issues.length, url: `https://github.com/${target}/issues/${issues.length}` } };
    },
    state: (_target, _account, { number }) => ({ ok: true, value: states.get(number) ?? "open" }),
    remote: (target, account) =>
      pushable.value
        ? { ok: true, value: { url: remoteUrl.value, env: identity } }
        : { ok: false, error: `アカウント ${account} には ${target} に push する権限がありません。` },
    findPullRequest: (target, _account, head) => {
      const found = prs.find((pr) => pr.target === target && pr.head === head);
      return { ok: true, value: found === undefined ? null : { number: prs.indexOf(found) + 1, url: found.url } };
    },
    createPullRequest: (target, account, pr) => {
      const url = `https://github.com/${target}/pull/${prs.length + 1}`;
      prs.push({ target, account, url, ...pr });
      return { ok: true, value: { number: prs.length, url } };
    },
  };
  const editing: { status: "edited" | "already" | "conflict"; reason: string; edits: { file: string; old_text: string; new_text: string }[]; calls: number } = {
    status: "edited",
    reason: "",
    edits: [{ file: "AGENTS.md", old_text: "# workspace\n", new_text: "# workspace\n- fetch を直接呼ばない\n" }],
    calls: 0,
  };
  const llm: Llm = () => {
    editing.calls += 1;
    return { ok: true, output: { status: editing.status, reason: editing.reason, edits: editing.edits }, costUsd: 0.1 };
  };

  return {
    root,
    home,
    workspace,
    env,
    writeConfig: (repo: string, yaml: string) => {
      mkdirSync(dirOf(repo), { recursive: true });
      writeFileSync(join(dirOf(repo), "config.yaml"), yaml);
    },
    writeProposals: (
      ...records: {
        title: string;
        change: string;
        files: string[];
        delivery: "pr" | "issue";
        groups?: string[];
        risky?: boolean;
        loosens_approval?: boolean;
        options?: { label: string; change: string; files: string[] }[];
      }[]
    ) => {
      const folder = join(dirOf("acme/workspace"), "refiners", "prevent");
      mkdirSync(folder, { recursive: true });
      writeFileSync(
        join(folder, "proposals.jsonl"),
        records
          .map(({ risky = false, ...record }) =>
            JSON.stringify({ at: "2026-11-06T00:30:00.000Z", groups: ["I-001"], risky, workdir: workspace, ...record }),
          )
          .map((line) => `${line}\n`)
          .join(""),
        { flag: "a" },
      );
    },
    issues,
    prs,
    origin,
    seed,
    remoteUrl,
    pushable,
    editing,
    setOpenCount: (count: number) => {
      open.count = count;
    },
    failNext: (error: string) => failures.push(error),
    closeAs: (number: number, state: ItemState) => states.set(number, state),
    sync: () => syncPublished(env, github),
    publish: (budgetUsd = 5) => publish(env, github, { llm, budget: new Budget(budgetUsd) }, new Date("2026-11-06T03:00:00.000Z")),
    arefine: (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", env }),
  };
}

describe("arefine publish --dry-run", () => {
  test("publish を有効にしたリポジトリのファイルを書き換える提案は、そのリポジトリに指定のアカウントで PR として出す予定にする", () => {
    const { env, workspace, writeConfig, writeProposals } = setup();
    writeConfig("acme/workspace", "publish:\n  account: alice\n");
    writeProposals({
      title: "fetch を直接呼ばない決まりを rule にする",
      change: "rule を足す",
      files: [join(workspace, "AGENTS.md"), join(workspace, ".claude/rules/fetch.md")],
      delivery: "pr",
    });

    const [section] = planPublish(env);

    expect(section?.items.map(({ kind, target, account, files, skip }) => ({ kind, target, account, files, skip }))).toEqual([
      { kind: "pr", target: "acme/workspace", account: "alice", files: ["AGENTS.md", ".claude/rules/fetch.md"], skip: null },
    ]);
  });

  test("ユーザー単位の設定への提案は、書き換えるファイルがあるリポジトリに出す予定にする", () => {
    const { env, home, workspace, writeConfig } = setup();
    writeConfig("acme/workspace", "publish:\n  account: alice\n");
    mkdirSync(join(home, "_user", "refiners", "prevent"), { recursive: true });
    writeFileSync(
      join(home, "_user", "refiners", "prevent", "proposals.jsonl"),
      `${JSON.stringify({ at: "2026-11-06T00:30:00.000Z", title: "報告の書き方を AGENTS.md に書く", change: "書き足す", groups: ["I-001"], files: [join(workspace, "AGENTS.md")], delivery: "pr", risky: false, workdir: workspace })}\n`,
    );

    expect(planPublish(env).map(({ repo, items }) => ({ repo, items: items.map(({ target, files, skip }) => ({ target, files, skip })) }))).toEqual([
      { repo: "ユーザー単位の設定", items: [{ target: "acme/workspace", files: ["AGENTS.md"], skip: null }] },
    ]);
  });

  test("まとめ先で publish を有効にしても、include_repos のリポジトリのファイルを書き換える提案は出さない", () => {
    const { env, workspace, writeConfig, writeProposals } = setup();
    writeConfig("acme/workspace", "include_repos:\n  - acme/app\npublish:\n  account: alice\n");
    writeProposals({ title: "app の CLAUDE.md に書く", change: "書き足す", files: [join(workspace, "app/CLAUDE.md")], delivery: "pr" });

    const [section] = planPublish(env);

    expect(section?.items.map(({ target, skip }) => ({ target, skip }))).toEqual([
      { target: "acme/app", skip: "acme/app の config.yaml で publish を有効にしていないので、レポートにだけ残します。" },
    ]);
  });

  test("まとめ先と include_repos のリポジトリの両方のファイルを書き換える提案は、まとめ先にも出さない", () => {
    const { env, workspace, writeConfig, writeProposals } = setup();
    writeConfig("acme/workspace", "include_repos:\n  - acme/app\npublish:\n  account: alice\n");
    writeProposals({
      title: "両方の CLAUDE.md に書く",
      change: "書き足す",
      files: [join(workspace, "CLAUDE.md"), join(workspace, "app/CLAUDE.md")],
      delivery: "pr",
    });

    const [section] = planPublish(env);

    expect(section?.items.map(({ target, skip }) => ({ target, skip }))).toEqual([
      { target: null, skip: "複数のリポジトリのファイルを書き換える提案なので、レポートにだけ残します。" },
    ]);
  });

  test("作業フォルダの外のファイルを書き換える提案は、レポートにだけ残す", () => {
    const { env, root, writeConfig, writeProposals } = setup();
    writeConfig("acme/workspace", "publish:\n  account: alice\n");
    writeProposals({ title: "ユーザー単位の設定に書く", change: "書き足す", files: [join(root, "dotfiles/CLAUDE.md")], delivery: "pr" });

    const [section] = planPublish(env);

    expect(section?.items[0]?.skip).toBe(
      `作業フォルダの外のファイル（${join(root, "dotfiles/CLAUDE.md")}）を書き換える提案なので、レポートにだけ残します。`,
    );
  });

  test("settings・CI・hook を書き換える提案も、承認や確認を省く方向の提案も、PR にする", () => {
    const { env, workspace, writeConfig, writeProposals } = setup();
    writeConfig("acme/workspace", "publish:\n  account: alice\n");
    writeProposals(
      { title: "settings で止める", change: "deny に足す", files: [join(workspace, ".claude/settings.json")], delivery: "pr", groups: ["I-001"] },
      { title: "CI で止める", change: "workflow を足す", files: [join(workspace, ".github/workflows/check.yml")], delivery: "pr", groups: ["I-002"] },
      { title: "配布する hook で止める", change: "hook を足す", files: [join(workspace, "claude/hooks/guard.sh")], delivery: "pr", groups: ["I-003"] },
      { title: "確認なしで PR を作ってよい", change: "書き足す", files: [join(workspace, "AGENTS.md")], delivery: "pr", groups: ["I-004"], loosens_approval: true },
    );

    const [section] = planPublish(env);

    expect(section?.items.map(({ title, kind, draft }) => ({ title, kind, draft }))).toEqual([
      { title: "settings で止める", kind: "pr", draft: false },
      { title: "CI で止める", kind: "pr", draft: false },
      { title: "配布する hook で止める", kind: "pr", draft: false },
      { title: "確認なしで PR を作ってよい", kind: "pr", draft: false },
    ]);
  });

  test("取り返しのつかない操作についての指示を含む提案は、Draft の PR にする", () => {
    const { env, workspace, writeConfig, writeProposals } = setup();
    writeConfig("acme/workspace", "publish:\n  account: alice\n");
    writeProposals(
      { title: "force push しない", change: "書き足す", files: [join(workspace, "AGENTS.md")], delivery: "pr", groups: ["I-001"], risky: true },
      { title: "fetch を直接呼ばない", change: "書き足す", files: [join(workspace, "AGENTS.md")], delivery: "pr", groups: ["I-002"] },
    );

    const [section] = planPublish(env);

    expect(section?.items.map(({ title, kind, draft, notes }) => ({ title, kind, draft, notes }))).toEqual([
      { title: "force push しない", kind: "pr", draft: true, notes: ["取り返しのつかない操作についての指示を含むので、Draft の PR にします。"] },
      { title: "fetch を直接呼ばない", kind: "pr", draft: false, notes: [] },
    ]);
  });

  test.each([
    ["手元のパス", "/Users/alice/works/app/AGENTS.md を参考にします", "本文に手元のパスが入っているので、レポートにだけ残します。"],
    ["ほかのリポジトリの名前", "acme/app でも出た指示です", "本文にほかのリポジトリの名前（acme/app、app）が入っているので、レポートにだけ残します。"],
  ])("本文に%sが入っている提案は出さない", (_, change, skip) => {
    const { env, workspace, writeConfig, writeProposals } = setup();
    writeConfig("acme/workspace", "publish:\n  account: alice\n");
    writeConfig("acme/app", "refiners:\n  prevent:\n    enabled: true\n");
    writeProposals({ title: "fetch を直接呼ばない", change, files: [join(workspace, "AGENTS.md")], delivery: "issue" });

    const [section] = planPublish(env);

    expect(section?.items.map((item) => item.skip)).toEqual([skip]);
  });

  test("出す先の publish に allow_repo_names を書くと、本文にほかのリポジトリの名前が入っていても出し、手元のパスが入っていれば出さない", () => {
    const { env, workspace, writeConfig, writeProposals } = setup();
    writeConfig("acme/workspace", "publish:\n  account: alice\n  allow_repo_names: true\n");
    writeConfig("acme/app", "refiners:\n  prevent:\n    enabled: true\n");
    writeProposals(
      { title: "app の指示を書く", change: "acme/app でも出た指示です", files: [join(workspace, "AGENTS.md")], delivery: "pr", groups: ["I-001"] },
      { title: "パスを書く", change: "/Users/alice/works/app/AGENTS.md を参考にします", files: [join(workspace, "AGENTS.md")], delivery: "pr", groups: ["I-002"] },
    );

    const [section] = planPublish(env);

    expect(section?.items.map(({ title, skip }) => ({ title, skip }))).toEqual([
      { title: "app の指示を書く", skip: null },
      { title: "パスを書く", skip: "本文に手元のパスが入っているので、レポートにだけ残します。" },
    ]);
  });

  test("根拠になった発話を本文にそのまま写した提案は出さず、言い換えた提案は、発話と同じパスを書いていても出す", () => {
    const { env, home, workspace, writeConfig, writeProposals } = setup();
    writeConfig("acme/workspace", "publish:\n  account: alice\n");
    const dir = join(home, "acme__workspace");
    writeFileSync(
      join(dir, "candidates.jsonl"),
      `${JSON.stringify({ id: "c-1", text: "API を叩くときは fetch を直接呼ばずに、必ず apiClient を通してください。src/lib/api-client.ts にあります" })}\n`,
    );
    writeFileSync(
      join(dir, "observations.jsonl"),
      `${JSON.stringify({ id: "obs_a", at: "2026-11-01T10:00:00.000Z", source: "claude-session", repo: "acme/workspace", cwd: workspace, summary: "fetch を直接呼ばない", ref: { candidate: "c-1", session: "s-1", log: null } })}\n`,
    );
    mkdirSync(join(dir, "refiners", "prevent"), { recursive: true });
    writeFileSync(
      join(dir, "refiners", "prevent", "registry.json"),
      JSON.stringify({
        groups: [
          { id: "I-001", summary: "fetch を直接呼ばない", observation_ids: ["obs_a"], judged_at: null, count_at_judgment: null, trackable: null, resolved_at: null, state: null },
        ],
        unassigned: [],
      }),
    );
    writeProposals(
      { title: "発話を写す", change: "「fetch を直接呼ばずに、必ず apiClient を通してください」と書く", files: [join(workspace, "AGENTS.md")], delivery: "issue" },
      { title: "言い換える", change: "API の呼び出しは src/lib/api-client.ts にまとめる、と書く", files: [join(workspace, "AGENTS.md")], delivery: "issue" },
    );

    const [section] = planPublish(env);

    expect(section?.items.map(({ title, skip }) => ({ title, skip }))).toEqual([
      { title: "発話を写す", skip: "本文に発話がそのまま入っているので、レポートにだけ残します。" },
      { title: "言い換える", skip: null },
    ]);
  });

  test("試し実行は出すものを表示するだけで、~/.arefine のファイルを書き換えない", () => {
    const { home, workspace, writeConfig, writeProposals, arefine } = setup();
    writeConfig("acme/workspace", "publish:\n  account: alice\n");
    writeProposals({ title: "fetch を直接呼ばない", change: "AGENTS.md に書き足す", files: [join(workspace, "AGENTS.md")], delivery: "pr" });
    const snapshot = () =>
      readdirSync(home, { recursive: true, encoding: "utf8" })
        .toSorted()
        .map((path) => `${path} ${statSync(join(home, path)).mtimeMs}`);
    const before = snapshot();

    const result = arefine("publish", "--dry-run");

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("PR を acme/workspace に、アカウント alice で出します。");
    expect(result.stdout).toContain("    AGENTS.md に書き足す");
    expect(snapshot()).toEqual(before);
  });

});

describe("arefine publish", () => {
  test("issue にする提案を、指定のアカウントで issue として出し、同じ提案は次の publish で出し直さない", () => {
    const { workspace, writeConfig, writeProposals, issues, publish } = setup();
    writeConfig("acme/workspace", "publish:\n  account: alice\n");
    writeProposals({ title: "fetch を直接呼ばない決まりを書く", change: "AGENTS.md に書き足す", files: [join(workspace, "AGENTS.md")], delivery: "issue" });

    publish();
    publish();

    expect(issues.map(({ target, account, title }) => ({ target, account, title }))).toEqual([
      { target: "acme/workspace", account: "alice", title: "fetch を直接呼ばない決まりを書く" },
    ]);
    expect(issues[0]?.body).toContain("AGENTS.md に書き足す");
    expect(issues[0]?.body).toContain("書き換えるファイル: `AGENTS.md`");
  });

  test("同じまとまりから issue を出したあとは、そのまとまりから出た別の提案を出さず、ほかのまとまりの提案は出す", () => {
    const { workspace, writeConfig, writeProposals, issues, publish } = setup();
    writeConfig("acme/workspace", "publish:\n  account: alice\n");
    writeProposals({ title: "AGENTS.md に書く", change: "書き足す", files: [join(workspace, "AGENTS.md")], delivery: "issue", groups: ["I-001"] });
    publish();
    writeProposals(
      { title: "AGENTS.md に書き直す", change: "書き直す", files: [join(workspace, "AGENTS.md")], delivery: "issue", groups: ["I-001"] },
      { title: "別の決まりを書く", change: "書き足す", files: [join(workspace, "AGENTS.md")], delivery: "issue", groups: ["I-002"] },
    );

    const outcomes = publish();

    expect(outcomes.map(({ item, result }) => ({ title: item.title, result }))).toEqual([
      { title: "AGENTS.md に書き直す", result: "skipped" },
      { title: "別の決まりを書く", result: "created" },
    ]);
    expect(issues.map(({ title }) => title)).toEqual(["AGENTS.md に書く", "別の決まりを書く"]);
  });

  test("出さないと決めた提案は、次の publish で判断し直さない", () => {
    const { workspace, writeConfig, writeProposals, publish } = setup();
    writeConfig("acme/workspace", "publish:\n  account: alice\n");
    writeProposals({ title: "パスを書く", change: "/Users/alice/works/app を見る", files: [join(workspace, "AGENTS.md")], delivery: "issue" });

    expect(publish().map(({ result }) => result)).toEqual(["skipped"]);
    expect(publish()).toEqual([]);
  });

  test("PR にする提案は、aRefine 専用の clone で書き換えて既定のブランチへの PR にし、利用者のチェックアウトには触らない", () => {
    const { workspace, origin, writeConfig, writeProposals, prs, issues, publish } = setup();
    writeConfig("acme/workspace", "publish:\n  account: alice\n");
    writeProposals({ title: "fetch を直接呼ばない決まりを書く", change: "AGENTS.md に書き足す", files: [join(workspace, "AGENTS.md")], delivery: "pr" });

    publish();
    publish();

    expect(prs.map(({ target, account, title, base }) => ({ target, account, title, base }))).toEqual([
      { target: "acme/workspace", account: "alice", title: "fetch を直接呼ばない決まりを書く", base: "main" },
    ]);
    expect(prs[0]?.body).toContain("取り入れないときは、マージせずに閉じてください。");
    expect(execFileSync("git", ["-C", origin, "show", `${prs[0]?.head ?? ""}:AGENTS.md`], { encoding: "utf8" })).toBe(
      "# workspace\n- fetch を直接呼ばない\n",
    );
    expect(readFileSync(join(workspace, "AGENTS.md"), "utf8")).toBe("# workspace\n");
    expect(issues).toEqual([]);
  });

  test("出す先の publish に allow_repo_names を書くと、ほかのリポジトリの名前を書き足す書き換えも PR にする", () => {
    const { workspace, writeConfig, writeProposals, editing, prs, issues, publish } = setup();
    writeConfig("acme/workspace", "publish:\n  account: alice\n  allow_repo_names: true\n");
    writeConfig("acme/app", "refiners:\n  prevent:\n    enabled: true\n");
    writeProposals({ title: "app の指示を書く", change: "書き足す", files: [join(workspace, "AGENTS.md")], delivery: "pr" });
    editing.edits = [{ file: "AGENTS.md", old_text: "# workspace\n", new_text: "# workspace\n- acme/app では fetch を直接呼ばない\n" }];

    publish();

    expect(prs.map(({ title }) => title)).toEqual(["app の指示を書く"]);
    expect(issues).toEqual([]);
  });

  test("Draft の PR にする提案は、Draft として作る", () => {
    const { workspace, writeConfig, writeProposals, prs, publish } = setup();
    writeConfig("acme/workspace", "publish:\n  account: alice\n");
    writeProposals({ title: "force push しない", change: "書き足す", files: [join(workspace, "AGENTS.md")], delivery: "pr", risky: true });

    publish();

    expect(prs.map(({ title, draft }) => ({ title, draft }))).toEqual([{ title: "force push しない", draft: true }]);
  });

  test("入れ方が 2 つの提案は、入れ方ごとに PR を出し、どちらの本文にもその入れ方の説明だけを載せる", () => {
    const { workspace, writeConfig, writeProposals, prs, issues, publish } = setup();
    writeConfig("acme/workspace", "publish:\n  account: alice\n");
    writeProposals({
      title: "fetch を直接呼ばない決まりを書く",
      change: "fetch を直接呼ぶ指示が 3 件",
      files: [join(workspace, "AGENTS.md")],
      delivery: "pr",
      options: [
        { label: "決まりとして書く", change: "AGENTS.md に決まりを書き足す", files: [join(workspace, "AGENTS.md")] },
        { label: "例を添えて書く", change: "AGENTS.md に例を添えて書き足す", files: [join(workspace, "AGENTS.md")] },
      ],
    });

    publish();
    publish();

    expect(prs.map(({ title }) => title)).toEqual([
      "fetch を直接呼ばない決まりを書く（案 1：決まりとして書く）",
      "fetch を直接呼ばない決まりを書く（案 2：例を添えて書く）",
    ]);
    expect(prs[0]?.body).toContain("AGENTS.md に決まりを書き足す");
    expect(prs[0]?.body).not.toContain("AGENTS.md に例を添えて書き足す");
    expect(prs[1]?.body).toContain("AGENTS.md に例を添えて書き足す");
    expect(prs[1]?.body).not.toContain("AGENTS.md に決まりを書き足す");
    expect(prs[0]?.body).toContain("見比べて片方をマージし、もう片方はマージせずに閉じてください。");
    expect(prs[0]?.head).not.toBe(prs[1]?.head);
    expect(issues).toEqual([]);
  });

  test("入れ方が 1 つの提案は、どの入れ方にも共通する説明と、その入れ方の説明の両方を載せた PR にする", () => {
    const { workspace, writeConfig, writeProposals, prs, publish } = setup();
    writeConfig("acme/workspace", "publish:\n  account: alice\n");
    writeProposals({
      title: "fetch を直接呼ばない決まりを書く",
      change: "fetch を直接呼ぶ指示が 3 件",
      files: [join(workspace, "AGENTS.md")],
      delivery: "pr",
      options: [{ label: "決まりとして書く", change: "AGENTS.md に決まりを書き足す", files: [join(workspace, "AGENTS.md")] }],
    });

    publish();

    expect(prs.map(({ title }) => title)).toEqual(["fetch を直接呼ばない決まりを書く"]);
    expect(prs[0]?.body).toContain("fetch を直接呼ぶ指示が 3 件\n\nAGENTS.md に決まりを書き足す");
    expect(prs[0]?.body).toContain("取り入れないときは、マージせずに閉じてください。");
  });

  test("入れ方ごとの 2 つの PR は、開いたままの issue と PR の上限まで 2 件空いていなければどちらも出さず、2 件空けば両方出す", () => {
    const { workspace, writeConfig, writeProposals, prs, setOpenCount, publish } = setup();
    writeConfig("acme/workspace", "publish:\n  account: alice\n");
    writeProposals({
      title: "fetch を直接呼ばない決まりを書く",
      change: "fetch を直接呼ぶ指示が 3 件",
      files: [join(workspace, "AGENTS.md")],
      delivery: "pr",
      options: [
        { label: "決まりとして書く", change: "AGENTS.md に決まりを書き足す", files: [join(workspace, "AGENTS.md")] },
        { label: "例を添えて書く", change: "AGENTS.md に例を添えて書き足す", files: [join(workspace, "AGENTS.md")] },
      ],
    });
    setOpenCount(9);

    expect(publish().map(({ result }) => result)).toEqual(["waiting", "waiting"]);
    expect(prs).toEqual([]);

    setOpenCount(8);
    publish();

    expect(prs.map(({ title }) => title)).toEqual([
      "fetch を直接呼ばない決まりを書く（案 1：決まりとして書く）",
      "fetch を直接呼ばない決まりを書く（案 2：例を添えて書く）",
    ]);
  });

  test("入れ方ごとの PR の片方がマージされたら、まだ出していないもう片方の入れ方は出さない", () => {
    const { workspace, writeConfig, writeProposals, prs, closeAs, sync, publish } = setup();
    writeConfig("acme/workspace", "publish:\n  account: alice\n");
    writeProposals({
      title: "fetch を直接呼ばない決まりを書く",
      change: "fetch を直接呼ぶ指示が 3 件",
      files: [join(workspace, "AGENTS.md")],
      delivery: "pr",
      options: [
        { label: "決まりとして書く", change: "AGENTS.md に決まりを書き足す", files: [join(workspace, "AGENTS.md")] },
        { label: "例を添えて書く", change: "AGENTS.md に例を添えて書き足す", files: [join(workspace, "AGENTS.md")] },
      ],
    });
    expect(publish(0.1).map(({ result }) => result)).toEqual(["created", "waiting"]);
    closeAs(1, "adopted");
    sync();

    const outcomes = publish();

    expect(outcomes.map((outcome) => (outcome.result === "skipped" ? outcome.reason : outcome.result))).toEqual([
      "もう一方の入れ方の PR がマージされたので、出しません。",
    ]);
    expect(prs.map(({ title }) => title)).toEqual(["fetch を直接呼ばない決まりを書く（案 1：決まりとして書く）"]);
  });

  test("入れ方が 3 つ以上の提案は、すべての入れ方を並べた 1 つの issue として出す", () => {
    const { workspace, writeConfig, writeProposals, prs, issues, publish } = setup();
    writeConfig("acme/workspace", "publish:\n  account: alice\n");
    writeProposals({
      title: "fetch を直接呼ばない決まりを書く",
      change: "fetch を直接呼ぶ指示が 3 件",
      files: [join(workspace, "AGENTS.md"), join(workspace, "CLAUDE.md"), join(workspace, ".claude/rules/fetch.md")],
      delivery: "issue",
      options: [
        { label: "AGENTS.md", change: "AGENTS.md に書き足す", files: [join(workspace, "AGENTS.md")] },
        { label: "CLAUDE.md", change: "CLAUDE.md に書き足す", files: [join(workspace, "CLAUDE.md")] },
        { label: "rule", change: "rule を足す", files: [join(workspace, ".claude/rules/fetch.md")] },
      ],
    });

    publish();

    expect(issues.map(({ title }) => title)).toEqual(["fetch を直接呼ばない決まりを書く"]);
    expect(issues[0]?.body).toContain("#### 案 1：AGENTS.md\n\nAGENTS.md に書き足す");
    expect(issues[0]?.body).toContain("#### 案 2：CLAUDE.md\n\nCLAUDE.md に書き足す");
    expect(issues[0]?.body).toContain("#### 案 3：rule\n\nrule を足す");
    expect(prs).toEqual([]);
  });

  test("PR を作ったのに記録できずに止まっても、次の publish では書き換え直さず、開いている PR を記録する", () => {
    const { home, workspace, writeConfig, writeProposals, prs, editing, publish } = setup();
    writeConfig("acme/workspace", "publish:\n  account: alice\n");
    writeProposals({ title: "fetch を直接呼ばない決まりを書く", change: "AGENTS.md に書き足す", files: [join(workspace, "AGENTS.md")], delivery: "pr" });
    publish();
    rmSync(join(home, "acme__workspace", "refiners", "prevent", "published.json"));

    const outcomes = publish();

    expect(outcomes.map(({ result }) => result)).toEqual(["created"]);
    expect(prs).toHaveLength(1);
    expect(editing.calls).toBe(1);
  });

  test("書き換えても差分が出なかった提案は、PR も issue も出さず、次の publish で書き換え直さない", () => {
    const { workspace, writeConfig, writeProposals, prs, issues, editing, publish } = setup();
    writeConfig("acme/workspace", "publish:\n  account: alice\n");
    writeProposals({ title: "すでにある決まりを書く", change: "AGENTS.md に書き足す", files: [join(workspace, "AGENTS.md")], delivery: "pr" });
    editing.edits = [{ file: "AGENTS.md", old_text: "# workspace\n", new_text: "# workspace\n" }];

    expect(publish().map(({ result }) => result)).toEqual(["skipped"]);
    expect(publish()).toEqual([]);
    expect(prs).toEqual([]);
    expect(issues).toEqual([]);
    expect(editing.calls).toBe(1);
  });

  test("claude がもう取り入れてあると答えた提案は、PR も issue も出さず、次の publish で考え直させない", () => {
    const { workspace, writeConfig, writeProposals, prs, issues, editing, publish } = setup();
    writeConfig("acme/workspace", "publish:\n  account: alice\n");
    writeProposals({ title: "すでにある決まりを書く", change: "AGENTS.md に書き足す", files: [join(workspace, "AGENTS.md")], delivery: "pr" });
    editing.status = "already";
    editing.reason = "AGENTS.md にもう書いてあります。";
    editing.edits = [];

    expect(publish().map((outcome) => (outcome.result === "skipped" ? outcome.reason : outcome.result))).toEqual([
      "もう取り入れてあるので、出しません。AGENTS.md にもう書いてあります。",
    ]);
    expect(publish()).toEqual([]);
    expect(prs).toEqual([]);
    expect(issues).toEqual([]);
    expect(editing.calls).toBe(1);
  });

  test("既定のブランチのファイルが提案と食い違っていると claude が答えた提案は、PR にせず、同じ提案を issue として出す", () => {
    const { workspace, writeConfig, writeProposals, prs, issues, editing, publish } = setup();
    writeConfig("acme/workspace", "publish:\n  account: alice\n");
    writeProposals({ title: "まだ push していない節に書き足す", change: "AGENTS.md の「テスト」の節に書き足す", files: [join(workspace, "AGENTS.md")], delivery: "pr" });
    editing.status = "conflict";
    editing.reason = "AGENTS.md に「テスト」の節がありません。";
    editing.edits = [];

    const outcomes = publish();

    expect(outcomes.map((outcome) => (outcome.result === "created" ? { kind: outcome.kind, note: outcome.note } : outcome.result))).toEqual([
      {
        kind: "issue",
        note: "既定のブランチのファイルが提案と食い違っていて書き換えられなかったので、PR でなく issue にしました。AGENTS.md に「テスト」の節がありません。",
      },
    ]);
    expect(prs).toEqual([]);
    expect(issues.map(({ title }) => title)).toEqual(["まだ push していない節に書き足す"]);
  });

  test("push できないアカウントなら、claude に書き換えさせずに止め、次の publish でもう一度確かめる", () => {
    const { workspace, writeConfig, writeProposals, prs, pushable, editing, publish } = setup();
    writeConfig("acme/workspace", "publish:\n  account: alice\n");
    writeProposals({ title: "fetch を直接呼ばない決まりを書く", change: "AGENTS.md に書き足す", files: [join(workspace, "AGENTS.md")], delivery: "pr" });
    pushable.value = false;

    expect(publish().map((outcome) => (outcome.result === "failed" ? outcome.error : outcome.result))).toEqual([
      "アカウント alice には acme/workspace に push する権限がありません。",
    ]);
    expect(editing.calls).toBe(0);
    pushable.value = true;

    expect(publish().map(({ result }) => result)).toEqual(["created"]);
    expect(prs).toHaveLength(1);
  });

  test.each([
    [
      "提案に挙げていないファイルまで書き換えようとした",
      { file: ".claude/settings.json", old_text: "", new_text: "{}\n" },
      "提案に挙げていないファイル（.claude/settings.json）まで書き換えようとしたので、PR でなく issue にしました。",
    ],
    [
      "書き換える箇所を 1 つに決められなかった",
      { file: "AGENTS.md", old_text: "# 見出しがない\n", new_text: "# workspace\n- fetch を直接呼ばない\n" },
      "AGENTS.md の中で書き換える箇所を 1 つに決められなかったので、PR でなく issue にしました。",
    ],
    [
      "書き換えた中身に手元のパスが入った",
      { file: "AGENTS.md", old_text: "# workspace\n", new_text: "# workspace\n- /Users/alice/works/app を見る\n" },
      "書き換えた中身に手元のパスが入っているので、PR でなく issue にしました。",
    ],
    [
      "++ で始まる足した行に手元のパスが入った",
      { file: "AGENTS.md", old_text: "# workspace\n", new_text: "# workspace\n++ /Users/alice/works/app\n" },
      "書き換えた中身に手元のパスが入っているので、PR でなく issue にしました。",
    ],
  ])("%s書き換えは PR にせず、同じ提案を issue として出す", (_, edit, note) => {
    const { workspace, writeConfig, writeProposals, prs, issues, editing, publish } = setup();
    writeConfig("acme/workspace", "publish:\n  account: alice\n");
    writeProposals({ title: "fetch を直接呼ばない決まりを書く", change: "AGENTS.md に書き足す", files: [join(workspace, "AGENTS.md")], delivery: "pr" });
    editing.edits = [edit];

    const outcomes = publish();

    expect(outcomes.map((outcome) => (outcome.result === "created" ? { kind: outcome.kind, note: outcome.note } : outcome.result))).toEqual([
      { kind: "issue", note },
    ]);
    expect(prs).toEqual([]);
    expect(issues[0]?.body).toContain("「Close as not planned」で閉じてください。");
  });

  test("リポジトリの外を指す symlink は書き換えずに、同じ提案を issue として出す", () => {
    const { root, home, workspace, seed, writeConfig, writeProposals, prs, issues, editing, publish } = setup();
    symlinkSync("../outside.md", join(seed, "linked.md"));
    execFileSync("git", ["-C", seed, "add", "linked.md"]);
    execFileSync("git", ["-C", seed, "commit", "-q", "-m", "link"], {
      env: { ...process.env, GIT_AUTHOR_NAME: "alice", GIT_AUTHOR_EMAIL: "alice@example.com", GIT_COMMITTER_NAME: "alice", GIT_COMMITTER_EMAIL: "alice@example.com" },
    });
    execFileSync("git", ["-C", seed, "push", "-q", "origin", "main"]);
    writeConfig("acme/workspace", "publish:\n  account: alice\n");
    writeProposals({ title: "linked.md に書く", change: "書き足す", files: [join(workspace, "linked.md")], delivery: "pr" });
    editing.edits = [{ file: "linked.md", old_text: "", new_text: "- fetch を直接呼ばない\n" }];

    const outcomes = publish();

    expect(outcomes.map((outcome) => (outcome.result === "created" ? outcome.note : outcome.result))).toEqual([
      "書き換える先（linked.md）が aRefine 専用の clone の中のファイルではないので、PR でなく issue にしました。",
    ]);
    expect(existsSync(join(home, "acme__workspace", "outside.md"))).toBe(false);
    expect(existsSync(join(root, "outside.md"))).toBe(false);
    expect(prs).toEqual([]);
    expect(issues).toHaveLength(1);
  });

  test("書き換える先がフォルダなら、PR にせず同じ提案を issue として出し、続く提案も出す", () => {
    const { workspace, seed, writeConfig, writeProposals, prs, issues, editing, publish } = setup();
    mkdirSync(join(seed, "docs"));
    writeFileSync(join(seed, "docs", "guide.md"), "# guide\n");
    execFileSync("git", ["-C", seed, "add", "docs"]);
    execFileSync("git", ["-C", seed, "commit", "-q", "-m", "docs"], {
      env: { ...process.env, GIT_AUTHOR_NAME: "alice", GIT_AUTHOR_EMAIL: "alice@example.com", GIT_COMMITTER_NAME: "alice", GIT_COMMITTER_EMAIL: "alice@example.com" },
    });
    execFileSync("git", ["-C", seed, "push", "-q", "origin", "main"]);
    writeConfig("acme/workspace", "publish:\n  account: alice\n");
    writeProposals(
      { title: "docs に書く", change: "書き足す", files: [join(workspace, "docs")], delivery: "pr", groups: ["I-001"] },
      { title: "AGENTS.md に書く", change: "書き足す", files: [join(workspace, "AGENTS.md")], delivery: "issue", groups: ["I-002"] },
    );
    editing.edits = [{ file: "docs", old_text: "# guide\n", new_text: "# guide\n- fetch を直接呼ばない\n" }];

    const outcomes = publish();

    expect(outcomes.map((outcome) => (outcome.result === "created" ? { kind: outcome.kind, note: outcome.note } : outcome.result))).toEqual([
      { kind: "issue", note: "書き換える先（docs）が aRefine 専用の clone の中のファイルではないので、PR でなく issue にしました。" },
      { kind: "issue", note: null },
    ]);
    expect(prs).toEqual([]);
    expect(issues.map(({ title }) => title)).toEqual(["docs に書く", "AGENTS.md に書く"]);
  });

  test("aRefine 専用の clone の origin が出す先と違えば、clone を作り直さずに止める", () => {
    const { root, home, workspace, writeConfig, writeProposals, remoteUrl, publish } = setup();
    writeConfig("acme/workspace", "publish:\n  account: alice\n");
    writeProposals({ title: "AGENTS.md に書く", change: "書き足す", files: [join(workspace, "AGENTS.md")], delivery: "pr", groups: ["I-001"] });
    publish();
    const clone = join(home, "acme__workspace", "clone");
    writeFileSync(join(clone, "notes.txt"), "残しておくメモ\n");
    remoteUrl.value = join(root, "other.git");
    writeProposals({ title: "別の決まりを書く", change: "書き足す", files: [join(workspace, "AGENTS.md")], delivery: "pr", groups: ["I-002"] });

    const outcomes = publish();

    expect(outcomes.map((outcome) => (outcome.result === "failed" ? outcome.error : outcome.result))).toEqual([
      `aRefine 専用の clone（${clone}）の origin が ${join(root, "other.git")} ではありません。このフォルダを消してから、もう一度実行してください。`,
    ]);
    expect(readFileSync(join(clone, "notes.txt"), "utf8")).toBe("残しておくメモ\n");
  });

  test("同じまとまりから出た提案が 2 件あれば、先の提案がまだ出せなくても、あとの提案を出さないとは決めない", () => {
    const { workspace, writeConfig, writeProposals, prs, issues, publish } = setup();
    writeConfig("acme/workspace", "publish:\n  account: alice\n");
    writeProposals(
      { title: "AGENTS.md に決まりを足す", change: "書き足す", files: [join(workspace, "AGENTS.md")], delivery: "pr", groups: ["I-001"] },
      { title: "AGENTS.md に書く", change: "書き足す", files: [join(workspace, "AGENTS.md")], delivery: "issue", groups: ["I-001"] },
    );

    expect(publish(0).map(({ item, result }) => ({ title: item.title, result }))).toEqual([
      { title: "AGENTS.md に決まりを足す", result: "waiting" },
      { title: "AGENTS.md に書く", result: "waiting" },
    ]);
    expect(publish().map(({ result }) => result)).toEqual(["created", "waiting"]);
    expect(publish().map(({ result }) => result)).toEqual(["skipped"]);
    expect(prs.map(({ title }) => title)).toEqual(["AGENTS.md に決まりを足す"]);
    expect(issues).toEqual([]);
  });

  test("aRefine が出して開いたままの issue と PR が 10 件あれば出さず、減ったあとの publish で出す", () => {
    const { workspace, writeConfig, writeProposals, issues, setOpenCount, publish } = setup();
    writeConfig("acme/workspace", "publish:\n  account: alice\n");
    writeProposals({ title: "AGENTS.md に書く", change: "書き足す", files: [join(workspace, "AGENTS.md")], delivery: "issue" });
    setOpenCount(10);
    publish();
    expect(issues).toEqual([]);
    setOpenCount(9);

    publish();

    expect(issues.map(({ title }) => title)).toEqual(["AGENTS.md に書く"]);
  });

  test("issue を作れなかった提案は、次の publish でもう一度出す", () => {
    const { workspace, writeConfig, writeProposals, issues, failNext, publish } = setup();
    writeConfig("acme/workspace", "publish:\n  account: alice\n");
    writeProposals({ title: "AGENTS.md に書く", change: "書き足す", files: [join(workspace, "AGENTS.md")], delivery: "issue" });
    failNext("HTTP 502");

    expect(publish().map(({ result }) => result)).toEqual(["failed"]);
    publish();

    expect(issues.map(({ title }) => title)).toEqual(["AGENTS.md に書く"]);
  });

  test("publish を有効にしていないリポジトリへの提案は、あとで有効にすれば出す", () => {
    const { workspace, writeConfig, writeProposals, issues, publish } = setup();
    writeConfig("acme/workspace", "refiners:\n  prevent:\n    enabled: true\n");
    writeProposals({ title: "AGENTS.md に書く", change: "書き足す", files: [join(workspace, "AGENTS.md")], delivery: "issue" });
    publish();
    expect(issues).toEqual([]);
    writeConfig("acme/workspace", "publish:\n  account: alice\n");

    publish();

    expect(issues.map(({ title }) => title)).toEqual(["AGENTS.md に書く"]);
  });

  test("まだ出していない提案がなければ、そう伝えて正常終了する", () => {
    const { arefine } = setup();

    const result = arefine("publish");

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("まだ出していない提案はありません。");
  });
});
