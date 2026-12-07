import { spawnSync } from "node:child_process";
import { z } from "zod";
import { parseJson } from "../pipeline/jsonl.ts";

export const LABEL = "arefine";

export type ItemKind = "issue" | "pr";
export type ItemState = "open" | "adopted" | "rejected";
export type GitHubResult<T> = { ok: true; value: T } | { ok: false; error: string };

export type GitHub = {
  openCount: (target: string, account: string) => GitHubResult<number>;
  createIssue: (target: string, account: string, issue: { title: string; body: string }) => GitHubResult<{ number: number; url: string }>;
  state: (target: string, account: string, item: { kind: ItemKind; number: number }) => GitHubResult<ItemState>;
};

const Numbers = z.array(z.object({ number: z.number() }));
const Labels = z.array(z.object({ name: z.string() }));
const IssueState = z.object({ state: z.string(), stateReason: z.string().nullable().optional() });
const PrState = z.object({ state: z.string() });

export const ghGitHub: GitHub = {
  openCount: (target, account) => {
    const lists = (["issue", "pr"] as const).map((kind) =>
      json(gh(account, [kind, "list", "-R", target, "--label", LABEL, "--state", "open", "--json", "number", "--limit", "100"]), Numbers),
    );
    const failed = lists.find((list) => !list.ok) ?? null;
    if (failed !== null && !failed.ok) {
      return failed;
    }
    return { ok: true, value: lists.reduce((sum, list) => sum + (list.ok ? list.value.length : 0), 0) };
  },
  createIssue: (target, account, { title, body }) => {
    const listed = gh(account, ["label", "list", "-R", target, "--search", LABEL, "--json", "name", "--limit", "100"]);
    const labels = json(emptyOutputAsNoMatch(listed), Labels);
    if (!labels.ok) {
      return labels;
    }
    if (!labels.value.some((label) => label.name === LABEL)) {
      const created = gh(account, ["label", "create", LABEL, "-R", target, "--description", "aRefine が出した提案", "--color", "5319E7"]);
      if (!created.ok) {
        return created;
      }
    }
    const issue = gh(account, ["issue", "create", "-R", target, "--title", title, "--body-file", "-", "--label", LABEL], body);
    if (!issue.ok) {
      return issue;
    }
    const url = issue.value.trim();
    const number = Number(/\/issues\/(\d+)$/.exec(url)?.[1]);
    return Number.isInteger(number) ? { ok: true, value: { number, url } } : { ok: false, error: `gh issue create の出力を読めません: ${url}` };
  },
  state: (target, account, { kind, number }) => {
    if (kind === "pr") {
      const pr = json(gh(account, ["pr", "view", String(number), "-R", target, "--json", "state"]), PrState);
      return pr.ok ? { ok: true, value: pr.value.state === "OPEN" ? "open" : pr.value.state === "MERGED" ? "adopted" : "rejected" } : pr;
    }
    const issue = json(gh(account, ["issue", "view", String(number), "-R", target, "--json", "state,stateReason"]), IssueState);
    if (!issue.ok) {
      return issue;
    }
    const { state, stateReason } = issue.value;
    return { ok: true, value: state === "OPEN" ? "open" : stateReason === "COMPLETED" ? "adopted" : "rejected" };
  },
};

function gh(account: string, args: string[], input?: string): GitHubResult<string> {
  const token = spawnSync("gh", ["auth", "token", "--user", account], { encoding: "utf8", timeout: 60 * 1000 });
  if (token.error || token.status !== 0) {
    return { ok: false, error: `gh でアカウント ${account} のトークンを取れません。gh auth login でこのアカウントにログインしてください。` };
  }
  const child = spawnSync("gh", args, {
    encoding: "utf8",
    input,
    env: { ...process.env, GH_TOKEN: token.stdout.trim() },
    timeout: 60 * 1000,
  });
  if (child.error) {
    return { ok: false, error: `gh を実行できません: ${child.error.message}` };
  }
  if (child.status !== 0) {
    return { ok: false, error: `gh ${args.slice(0, 2).join(" ")} が失敗しました: ${child.stderr.trim()}` };
  }
  return { ok: true, value: child.stdout };
}

function emptyOutputAsNoMatch(result: GitHubResult<string>): GitHubResult<string> {
  return result.ok && result.value.trim() === "" ? { ok: true, value: "[]" } : result;
}

function json<T>(result: GitHubResult<string>, schema: z.ZodType<T>): GitHubResult<T> {
  if (!result.ok) {
    return result;
  }
  const parsed = schema.safeParse(parseJson(result.value));
  return parsed.success ? { ok: true, value: parsed.data } : { ok: false, error: `gh の出力を読めません: ${result.value.slice(0, 200)}` };
}
