import { spawnSync } from "node:child_process";
import { z } from "zod";
import { parseJson } from "../pipeline/jsonl.ts";

export const LABEL = "arefine";

export type ItemKind = "issue" | "pr";
export type ItemState = "open" | "adopted" | "rejected";
export type GitHubResult<T> = { ok: true; value: T } | { ok: false; error: string };

export type Created = { number: number; url: string };
export type Remote = { url: string; env: Record<string, string> };
export type PullRequest = { title: string; body: string; head: string; base: string; draft: boolean };

export type GitHub = {
  openCount: (target: string, account: string) => GitHubResult<number>;
  createIssue: (target: string, account: string, issue: { title: string; body: string }) => GitHubResult<Created>;
  state: (target: string, account: string, item: { kind: ItemKind; number: number }) => GitHubResult<ItemState>;
  remote: (target: string, account: string) => GitHubResult<Remote>;
  findPullRequest: (target: string, account: string, head: string) => GitHubResult<Created | null>;
  createPullRequest: (target: string, account: string, pr: PullRequest) => GitHubResult<Created>;
};

const Numbers = z.array(z.object({ number: z.number() }));
const Found = z.array(z.object({ number: z.number(), url: z.string() }));
const User = z.object({ login: z.string(), id: z.number() });
const Repo = z.object({ permissions: z.object({ push: z.boolean() }).optional() });
const Labels = z.array(z.object({ name: z.string() }));
const IssueState = z.object({ state: z.string(), stateReason: z.string().nullable().optional() });
const PrState = z.object({ state: z.string() });

export const ghGitHub: GitHub = {
  openCount: (target, account) => {
    const lists = (["issue", "pr"] as const).map((kind) =>
      json(gh(account, [kind, "list", "-R", target, "--label", LABEL, "--state", "open", "--json", "number", "--limit", "100"]), Numbers),
    );
    const failed = lists.find((list) => !list.ok);
    if (failed !== undefined && !failed.ok) {
      return failed;
    }
    return { ok: true, value: lists.reduce((sum, list) => sum + (list.ok ? list.value.length : 0), 0) };
  },
  createIssue: (target, account, { title, body }) => {
    const label = ensureLabel(target, account);
    if (!label.ok) {
      return label;
    }
    return createdFrom(gh(account, ["issue", "create", "-R", target, "--title", title, "--body-file", "-", "--label", LABEL], body), "issues");
  },
  remote: (target, account) => {
    const token = tokenOf(account);
    if (!token.ok) {
      return token;
    }
    const repo = json(gh(account, ["api", `repos/${target}`]), Repo);
    if (!repo.ok) {
      return repo;
    }
    if (repo.value.permissions?.push === false) {
      return { ok: false, error: `アカウント ${account} には ${target} に push する権限がありません。publish.account に push できるアカウントを書いてください。` };
    }
    const user = json(gh(account, ["api", "user"]), User);
    if (!user.ok) {
      return user;
    }
    const { login, id } = user.value;
    const email = `${id}+${login}@users.noreply.github.com`;
    return {
      ok: true,
      value: {
        url: `https://github.com/${target}.git`,
        env: {
          AREFINE_GH_TOKEN: token.value,
          GIT_CONFIG_COUNT: "2",
          GIT_CONFIG_KEY_0: "credential.helper",
          GIT_CONFIG_VALUE_0: "",
          GIT_CONFIG_KEY_1: "credential.helper",
          GIT_CONFIG_VALUE_1: '!f() { echo username=x-access-token; echo "password=$AREFINE_GH_TOKEN"; }; f',
          GIT_AUTHOR_NAME: login,
          GIT_AUTHOR_EMAIL: email,
          GIT_COMMITTER_NAME: login,
          GIT_COMMITTER_EMAIL: email,
        },
      },
    };
  },
  findPullRequest: (target, account, head) => {
    const found = json(gh(account, ["pr", "list", "-R", target, "--head", head, "--state", "open", "--json", "number,url"]), Found);
    return found.ok ? { ok: true, value: found.value[0] ?? null } : found;
  },
  createPullRequest: (target, account, { title, body, head, base, draft }) => {
    const label = ensureLabel(target, account);
    if (!label.ok) {
      return label;
    }
    return createdFrom(
      gh(
        account,
        ["pr", "create", "-R", target, "--base", base, "--head", head, "--title", title, "--body-file", "-", "--label", LABEL, ...(draft ? ["--draft"] : [])],
        body,
      ),
      "pull",
    );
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

function ensureLabel(target: string, account: string): GitHubResult<string> {
  const listed = gh(account, ["label", "list", "-R", target, "--search", LABEL, "--json", "name", "--limit", "100"]);
  const labels = json(emptyOutputAsNoMatch(listed), Labels);
  if (!labels.ok) {
    return labels;
  }
  if (labels.value.some((label) => label.name === LABEL)) {
    return { ok: true, value: LABEL };
  }
  return gh(account, ["label", "create", LABEL, "-R", target, "--description", "aRefine が出した提案", "--color", "5319E7"]);
}

function createdFrom(result: GitHubResult<string>, path: "issues" | "pull"): GitHubResult<Created> {
  if (!result.ok) {
    return result;
  }
  const url = result.value.trim();
  const number = Number(new RegExp(`/${path}/(\\d+)$`).exec(url)?.[1]);
  return Number.isInteger(number) ? { ok: true, value: { number, url } } : { ok: false, error: `gh の出力から URL を読めません: ${url}` };
}

function tokenOf(account: string): GitHubResult<string> {
  const token = spawnSync("gh", ["auth", "token", "--user", account], { encoding: "utf8", timeout: 60 * 1000 });
  if (token.error || token.status !== 0) {
    return { ok: false, error: `gh でアカウント ${account} のトークンを取れません。gh auth login でこのアカウントにログインしてください。` };
  }
  return { ok: true, value: token.stdout.trim() };
}

function gh(account: string, args: string[], input?: string): GitHubResult<string> {
  const token = tokenOf(account);
  if (!token.ok) {
    return token;
  }
  const child = spawnSync("gh", args, {
    encoding: "utf8",
    input,
    env: { ...process.env, GH_TOKEN: token.value },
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
