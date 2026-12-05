import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, onTestFinished, test } from "vitest";
import { planPublish } from "../src/pipeline/publish.ts";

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
      ...records: { title: string; change: string; files: string[]; delivery: "pr" | "issue"; risky?: boolean }[]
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
      );
    },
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
      { title: "settings で止める", change: "deny に足す", files: [join(workspace, ".claude/settings.json")], delivery: "pr" },
      { title: "CI で止める", change: "workflow を足す", files: [join(workspace, ".github/workflows/check.yml")], delivery: "pr" },
    );

    const [section] = planPublish(env);

    expect(section?.items.map(({ title, kind }) => ({ title, kind }))).toEqual([
      { title: "settings で止める", kind: "issue" },
      { title: "CI で止める", kind: "issue" },
    ]);
  });

  test("取り返しのつかない操作についての指示を含む提案は、観点が PR と答えても issue にする", () => {
    const { env, workspace, writeConfig, writeProposals } = setup();
    writeConfig("acme/workspace", "publish:\n  account: alice\n");
    writeProposals(
      { title: "force push しない", change: "書き足す", files: [join(workspace, "AGENTS.md")], delivery: "pr", risky: true },
      { title: "fetch を直接呼ばない", change: "書き足す", files: [join(workspace, "AGENTS.md")], delivery: "pr" },
    );

    const [section] = planPublish(env);

    expect(section?.items.map(({ title, kind }) => ({ title, kind }))).toEqual([
      { title: "force push しない", kind: "issue" },
      { title: "fetch を直接呼ばない", kind: "pr" },
    ]);
  });

  test("本文に手元のパスやほかのリポジトリの名前があれば、注意を添える", () => {
    const { env, workspace, writeConfig, writeProposals } = setup();
    writeConfig("acme/workspace", "publish:\n  account: alice\n");
    writeConfig("acme/app", "refiners:\n  prevent:\n    enabled: true\n");
    mkdirSync(join(env.AREFINE_HOME, "logs"));
    writeProposals({
      title: "fetch を直接呼ばない",
      change: "acme/app でも出た指示です。/Users/alice/works/app/AGENTS.md と logs を参考にします",
      files: [join(workspace, "AGENTS.md")],
      delivery: "pr",
    });

    const [section] = planPublish(env);

    expect(section?.items[0]?.warnings).toEqual([
      "本文に手元のパスが入っています。",
      "本文にほかのリポジトリの名前（acme/app、app）が入っています。",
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

  test("--dry-run を付けずに実行すると、まだ PR と issue を作れないことを伝えて止める", () => {
    const { arefine } = setup();

    const result = arefine("publish");

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("arefine publish --dry-run で、出すものを確かめられます。");
  });
});
