import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { GitHubResult, Remote } from "./gh.ts";

export type Change = { files: string[]; added: string };

export function prepareClone(dir: string, remote: Remote, branch: string): GitHubResult<{ base: string }> {
  if (!existsSync(join(dir, ".git"))) {
    mkdirSync(dirname(dir), { recursive: true });
    const cloned = git(dirname(dir), remote, ["clone", "--quiet", remote.url, dir]);
    if (!cloned.ok) {
      return cloned;
    }
  }
  const origin = git(dir, remote, ["remote", "get-url", "origin"]);
  if (!origin.ok) {
    return origin;
  }
  if (origin.value.trim() !== remote.url) {
    return { ok: false, error: `aRefine 専用の clone（${dir}）の origin が ${remote.url} ではありません。このフォルダを消してから、もう一度実行してください。` };
  }
  const fetched = steps(dir, remote, [
    ["fetch", "--quiet", "--prune", "origin"],
    ["remote", "set-head", "origin", "--auto"],
  ]);
  if (!fetched.ok) {
    return fetched;
  }
  const head = git(dir, remote, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
  if (!head.ok) {
    return head;
  }
  const base = head.value.trim().replace(/^origin\//, "");
  const reset = steps(dir, remote, [
    ["reset", "--hard", "--quiet"],
    ["clean", "-fdxq"],
    ["checkout", "--quiet", "-B", branch, `origin/${base}`],
  ]);
  return reset.ok ? { ok: true, value: { base } } : reset;
}

export function stagedChange(dir: string, remote: Remote): GitHubResult<Change> {
  const added = git(dir, remote, ["add", "--all"]);
  if (!added.ok) {
    return added;
  }
  const names = git(dir, remote, ["diff", "--cached", "--name-only", "-z"]);
  if (!names.ok) {
    return names;
  }
  const diff = git(dir, remote, ["diff", "--cached", "--unified=0", "--no-color"]);
  if (!diff.ok) {
    return diff;
  }
  return {
    ok: true,
    value: {
      files: names.value.split("\0").filter((name) => name !== ""),
      added: diff.value
        .split(/^diff --git /m)
        .flatMap((section) => {
          const lines = section.split("\n");
          const hunk = lines.findIndex((line) => line.startsWith("@@"));
          return hunk === -1 ? [] : lines.slice(hunk);
        })
        .filter((line) => line.startsWith("+"))
        .map((line) => line.slice(1))
        .join("\n"),
    },
  };
}

export function commitAndPush(dir: string, remote: Remote, branch: string, message: string): GitHubResult<string> {
  return steps(dir, remote, [
    ["commit", "--quiet", "--no-verify", "--message", message],
    ["push", "--quiet", "--force", "--no-verify", "origin", `HEAD:refs/heads/${branch}`],
  ]);
}

function steps(dir: string, remote: Remote, commands: string[][]): GitHubResult<string> {
  for (const args of commands) {
    const result = git(dir, remote, args);
    if (!result.ok) {
      return result;
    }
  }
  return { ok: true, value: "" };
}

function git(cwd: string, remote: Remote, args: string[]): GitHubResult<string> {
  const child = spawnSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", ...remote.env },
    timeout: 5 * 60 * 1000,
  });
  if (child.error) {
    return { ok: false, error: `git を実行できません: ${child.error.message}` };
  }
  if (child.status !== 0) {
    return { ok: false, error: `git ${args[0] ?? ""} が失敗しました: ${child.stderr.trim()}` };
  }
  return { ok: true, value: child.stdout };
}
