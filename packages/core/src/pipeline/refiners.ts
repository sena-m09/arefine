import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { Config } from "../config/config.ts";
import { readYaml } from "../config/yaml.ts";
import { Source } from "./observation.ts";

export const BUILTIN_REFINERS_DIR = fileURLToPath(new URL("../../../../refiners/", import.meta.url));

const RefinerManifest = z.object({
  name: z.string().regex(/^[a-z0-9-]+$/),
  description: z.string(),
  inputs: z.array(Source).min(1),
  default_enabled: z.boolean(),
  former_names: z.array(z.string()).default([]),
  judge: z
    .object({
      threshold: z.number().int().positive().default(1),
      rejudge_after: z.number().int().positive().default(1),
      flags: z.array(z.enum(["stated_as_rule", "risk_kind"])).default([]),
    })
    .default({ threshold: 1, rejudge_after: 1, flags: [] }),
});

const JudgeSettings = z.object({
  threshold: z.number().int().positive().optional(),
  rejudge_after: z.number().int().positive().optional(),
});

export type Refiner = z.infer<typeof RefinerManifest> & {
  dir: string;
  skill: string;
  settings: Record<string, unknown>;
};

export type MissingRefiner = { name: string; renamedTo: string | null };

export type EnabledRefiners = {
  refiners: Refiner[];
  missing: MissingRefiner[];
};

export function enabledRefiners(config: Config, builtinDir: string = BUILTIN_REFINERS_DIR): EnabledRefiners {
  const all = [...listRefinerDirs(builtinDir), ...config.custom_refiners].map(readRefiner);
  const names = new Set(all.map((refiner) => refiner.name));
  const refiners = all
    .filter((refiner) => config.refiners[refiner.name]?.enabled ?? refiner.default_enabled)
    .map((refiner) => {
      const { enabled: _enabled, ...settings } = config.refiners[refiner.name] ?? {};
      return { ...refiner, settings, judge: { ...refiner.judge, ...judgeSettings(refiner.name, settings) } };
    });
  const missing = Object.entries(config.refiners)
    .filter(([name, settings]) => settings.enabled === true && !names.has(name))
    .map(([name]) => ({ name, renamedTo: all.find((refiner) => refiner.former_names.includes(name))?.name ?? null }));
  return { refiners, missing };
}

function judgeSettings(name: string, settings: Record<string, unknown>): { threshold?: number; rejudge_after?: number } {
  const parsed = JudgeSettings.safeParse(settings);
  if (!parsed.success) {
    throw new Error(`観点 ${name} の threshold と rejudge_after は、1 以上の整数にしてください。`);
  }
  const { threshold, rejudge_after } = parsed.data;
  return { ...(threshold === undefined ? {} : { threshold }), ...(rejudge_after === undefined ? {} : { rejudge_after }) };
}

function listRefinerDirs(root: string): string[] {
  if (!existsSync(root)) {
    return [];
  }
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(root, entry.name, "refiner.yaml")))
    .map((entry) => join(root, entry.name));
}

function readRefiner(dir: string): Omit<Refiner, "settings"> {
  const manifestFile = join(dir, "refiner.yaml");
  const skillFile = join(dir, "SKILL.md");
  if (!existsSync(manifestFile) || !existsSync(skillFile)) {
    throw new Error(`${dir} に refiner.yaml と SKILL.md が見つかりません。観点のディレクトリには両方を置いてください。`);
  }
  return { ...readYaml(manifestFile, RefinerManifest), dir, skill: readFileSync(skillFile, "utf8") };
}
