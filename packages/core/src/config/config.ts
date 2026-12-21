import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { readYaml } from "./yaml.ts";

const DEFAULT_BUDGET_USD = 1;

export const Schedule = z.enum(["daily", "weekly"]);
export type Schedule = z.infer<typeof Schedule>;

export type ScheduleTime = { hour: number; minute: number };

const timeError = (value: unknown) => `"08:30" のように 0:00〜23:59 の時刻で書いてください（いまの値: ${String(value)}）`;

const ScheduleTime = z.string({ error: (issue) => timeError(issue.input) }).transform((text, ctx): ScheduleTime => {
  const [, hour, minute] = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(text) ?? [];
  if (hour === undefined || minute === undefined) {
    ctx.addIssue({ code: "custom", message: timeError(text) });
    return z.NEVER;
  }
  return { hour: Number(hour), minute: Number(minute) };
});

const Config = z.object({
  budget_usd: z.number().positive().default(DEFAULT_BUDGET_USD),
  refiners: z.record(z.string(), z.looseObject({ enabled: z.boolean().optional() })).default({}),
  custom_refiners: z.array(z.string()).default([]),
  schedule: Schedule.default("daily"),
  schedule_time: ScheduleTime.default({ hour: 3, minute: 0 }),
});
export type Config = z.infer<typeof Config>;

export function configFile(home: string): string {
  return join(home, "config.yaml");
}

const RepoConfig = z.strictObject(
  {
    refiners: Config.shape.refiners,
    custom_refiners: Config.shape.custom_refiners,
    include_repos: z.array(z.string().regex(/^[^/\s]+\/[^/\s]+$/, "owner/name の形で書いてください")).default([]),
    checkout: z
      .string()
      .transform(expandHome)
      .refine(existsSync, "フォルダが見つかりません。観点に読ませるチェックアウトの場所を書いてください")
      .nullable()
      .default(null),
    propose_to: z
      .string()
      .transform(expandHome)
      .refine(existsSync, "フォルダが見つかりません。提案の置き場にするフォルダを書いてください")
      .nullable()
      .default(null),
    publish: z
      .strictObject({
        account: z.string().min(1, "PR と issue を出す GitHub アカウントを書いてください"),
        allow_repo_names: z.boolean().default(false),
      })
      .nullable()
      .default(null),
  },
  {
    error: (issue) =>
      issue.code === "unrecognized_keys"
        ? `リポジトリごとの config.yaml には refiners・custom_refiners・include_repos・checkout・propose_to・publish だけを書けます。${issue.keys.join("・")} はユーザー単位の config.yaml に書いてください`
        : undefined,
  },
);
type RepoConfig = z.infer<typeof RepoConfig>;

export function loadConfig(home: string): Config {
  const file = configFile(home);
  const config = existsSync(file) ? readYaml(file, Config) : Config.parse({});
  return { ...config, custom_refiners: config.custom_refiners.map(expandHome) };
}

export function readRepoConfig(repoDir: string): RepoConfig {
  const file = configFile(repoDir);
  return existsSync(file) ? readYaml(file, RepoConfig) : RepoConfig.parse({});
}

export function includedRepos(home: string): Map<string, string> {
  const hubs = existsSync(home)
    ? readdirSync(home, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && existsSync(configFile(join(home, entry.name))))
        .map((entry) => ({
          hub: entry.name.replace("__", "/"),
          file: configFile(join(home, entry.name)),
          include: readRepoConfig(join(home, entry.name)).include_repos,
        }))
    : [];
  const pairs = hubs.flatMap(({ hub, file, include }) => include.map((repo) => ({ repo, hub, file })));
  for (const [repo, claims] of Map.groupBy(pairs, ({ repo }) => repo)) {
    if (claims.length > 1) {
      throw new Error(`${repo} が、複数の config.yaml の include_repos に書かれています。まとめ先は 1 つにしてください。\n${claims.map(({ file }) => `  ${file}`).join("\n")}`);
    }
  }
  const chained = pairs.find(({ repo }) => hubs.some(({ hub, include }) => hub === repo && include.length > 0));
  if (chained !== undefined) {
    throw new Error(`${chained.repo} は、ほかのリポジトリをまとめているので、${chained.file} の include_repos には書けません。`);
  }
  return new Map(pairs.map(({ repo, hub }) => [repo, hub]));
}

export function withRepoConfig(config: Config, repo: RepoConfig): Config {
  const names = [...new Set([...Object.keys(config.refiners), ...Object.keys(repo.refiners)])];
  return {
    ...config,
    refiners: Object.fromEntries(names.map((name) => [name, { ...config.refiners[name], ...repo.refiners[name] }])),
    custom_refiners: [...new Set([...config.custom_refiners, ...repo.custom_refiners.map(expandHome)])],
  };
}

function expandHome(dir: string): string {
  return dir.startsWith("~/") ? join(homedir(), dir.slice(2)) : dir;
}
