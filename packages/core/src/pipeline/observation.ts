import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { parseJson } from "./jsonl.ts";

export const Source = z.enum(["claude-session", "codex-session", "pr-review"]);

export const RiskKind = z.enum(["data-loss", "leak", "outbound"]);

export const Landed = z.enum(["yes", "no", "unknown"]);

export const Scope = z.enum(["project", "user"]);

export const Invocation = z.object({ kind: z.enum(["skill", "agent"]), name: z.string(), dir: z.string().nullable() });
export type Invocation = z.infer<typeof Invocation>;

export const Invocations = z.object({ active: z.array(Invocation), recent: z.array(Invocation) });
export type Invocations = z.infer<typeof Invocations>;

export const Observation = z.object({
  id: z.string(),
  at: z.string(),
  source: Source,
  repo: z.string().nullable(),
  cwd: z.string(),
  summary: z.string(),
  stated_as_rule: z.boolean().default(false),
  risk_kind: RiskKind.nullable().default(null),
  landed: Landed.default("unknown"),
  scope: Scope.nullable().default(null),
  invocations: Invocations.nullable().default(null),
  ref: z.object({ candidate: z.string().nullable(), session: z.string(), log: z.string().nullable() }),
});

export type Observation = z.infer<typeof Observation>;

export function observationsFile(dir: string): string {
  return join(dir, "observations.jsonl");
}

export function readObservations(dir: string): Observation[] {
  const file = observationsFile(dir);
  if (!existsSync(file)) {
    return [];
  }
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .flatMap((line) => {
      const observation = Observation.safeParse(parseJson(line));
      return observation.success ? [observation.data] : [];
    });
}
