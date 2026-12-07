import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, onTestFinished, test } from "vitest";
import type { GitHub } from "../src/github/gh.ts";
import { planPublish, publish } from "../src/pipeline/publish.ts";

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
  const dirOf = (repo: string) => join(home, repo.replace("/", "__"));
  const env = { ...process.env, AREFINE_HOME: home };
  const issues: { target: string; account: string; title: string; body: string }[] = [];
  const open = { count: 0 };
  const failures: string[] = [];
  const github: GitHub = {
    openCount: () => ({ ok: true, value: open.count }),
    createIssue: (target, account, issue) => {
      const error = failures.shift() ?? null;
      if (error !== null) {
        return { ok: false, error };
      }
      issues.push({ target, account, ...issue });
      return { ok: true, value: { number: issues.length, url: `https://github.com/${target}/issues/${issues.length}` } };
    },
    state: () => ({ ok: true, value: "open" }),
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
    setOpenCount: (count: number) => {
      open.count = count;
    },
    failNext: (error: string) => failures.push(error),
    publish: () => publish(env, github, new Date("2026-11-06T03:00:00.000Z")),
    arefine: (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", env }),
  };
}

describe("arefine publish --dry-run", () => {
  test("publish を有効にしたリポジトリのファイルを書き換える提案は、そのリポジトリに指定のアカウントで Draft PR として出す予定にする", () => {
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

  test("承認や自動の動きにかかわるファイルを書き換える提案は、観点が PR と答えても issue にする", () => {
    const { env, workspace, writeConfig, writeProposals } = setup();
    writeConfig("acme/workspace", "publish:\n  account: alice\n");
    writeProposals(
      { title: "settings で止める", change: "deny に足す", files: [join(workspace, ".claude/settings.json")], delivery: "pr", groups: ["I-001"] },
      { title: "CI で止める", change: "workflow を足す", files: [join(workspace, ".github/workflows/check.yml")], delivery: "pr", groups: ["I-002"] },
    );

    const [section] = planPublish(env);

    expect(section?.items.map(({ title, kind }) => ({ title, kind }))).toEqual([
      { title: "settings で止める", kind: "issue" },
      { title: "CI で止める", kind: "issue" },
    ]);
  });

  test("取り返しのつかない操作についての指示や、承認や確認を省く方向の変更を含む提案は、観点が PR と答えても issue にする", () => {
    const { env, workspace, writeConfig, writeProposals } = setup();
    writeConfig("acme/workspace", "publish:\n  account: alice\n");
    writeProposals(
      { title: "force push しない", change: "書き足す", files: [join(workspace, "AGENTS.md")], delivery: "pr", groups: ["I-001"], risky: true },
      { title: "確認なしで PR を作ってよい", change: "書き足す", files: [join(workspace, "AGENTS.md")], delivery: "pr", groups: ["I-002"], loosens_approval: true },
      { title: "fetch を直接呼ばない", change: "書き足す", files: [join(workspace, "AGENTS.md")], delivery: "pr", groups: ["I-003"] },
    );

    const [section] = planPublish(env);

    expect(section?.items.map(({ title, kind }) => ({ title, kind }))).toEqual([
      { title: "force push しない", kind: "issue" },
      { title: "確認なしで PR を作ってよい", kind: "issue" },
      { title: "fetch を直接呼ばない", kind: "pr" },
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
    expect(result.stdout).toContain("Draft PR を acme/workspace に、アカウント alice で出します。");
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

  test("Draft PR にする提案は、まだ出さずに残す", () => {
    const { workspace, writeConfig, writeProposals, issues, publish } = setup();
    writeConfig("acme/workspace", "publish:\n  account: alice\n");
    writeProposals({ title: "rule を足す", change: "書き足す", files: [join(workspace, ".claude/rules/fetch.md")], delivery: "pr" });

    expect(publish().map(({ result }) => result)).toEqual(["waiting"]);
    expect(publish().map(({ result }) => result)).toEqual(["waiting"]);
    expect(issues).toEqual([]);
  });

  test("同じまとまりから出た提案が 2 件あれば、先の提案がまだ出せなくても、あとの提案を出さないとは決めない", () => {
    const { workspace, writeConfig, writeProposals, issues, publish } = setup();
    writeConfig("acme/workspace", "publish:\n  account: alice\n");
    writeProposals(
      { title: "rule を足す", change: "書き足す", files: [join(workspace, ".claude/rules/fetch.md")], delivery: "pr", groups: ["I-001"] },
      { title: "AGENTS.md に書く", change: "書き足す", files: [join(workspace, "AGENTS.md")], delivery: "issue", groups: ["I-001"] },
    );

    expect(publish().map(({ item, result }) => ({ title: item.title, result }))).toEqual([
      { title: "rule を足す", result: "waiting" },
      { title: "AGENTS.md に書く", result: "waiting" },
    ]);
    expect(publish().map(({ result }) => result)).toEqual(["waiting", "waiting"]);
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
