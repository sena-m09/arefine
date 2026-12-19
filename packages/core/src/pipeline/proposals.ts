import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { parseJson } from "./jsonl.ts";

export const Delivery = z.enum(["pr", "issue"]);
export type Delivery = z.infer<typeof Delivery>;

export const ProposalOption = z.object({
  label: z.string().min(1),
  change: z.string().min(1),
  files: z.array(z.string()),
});
export type ProposalOption = z.infer<typeof ProposalOption>;

export function deliveryOf(options: readonly ProposalOption[]): Delivery {
  return options.length >= 3 ? "issue" : "pr";
}

export function optionsText(change: string, options: readonly ProposalOption[]): string {
  const [only] = options;
  if (options.length === 1 && only !== undefined) {
    return [change.trim(), "", only.change.trim()].join("\n");
  }
  return [
    change.trim(),
    ...options.flatMap((option, i) => ["", `#### 案 ${i + 1}：${option.label}`, "", option.change.trim()]),
  ].join("\n");
}

const ProposalRecord = z.object({
  at: z.string(),
  title: z.string(),
  change: z.string(),
  groups: z.array(z.string()),
  files: z.array(z.string()),
  delivery: Delivery,
  risky: z.boolean(),
  loosens_approval: z.boolean().default(false),
  options: z.array(ProposalOption).default([]),
  workdir: z.string().nullable(),
});
export type ProposalRecord = z.infer<typeof ProposalRecord>;
export type ProposalInput = z.input<typeof ProposalRecord>;

export function proposalsFile(dir: string, refinerName: string): string {
  return join(dir, "refiners", refinerName, "proposals.jsonl");
}

export function appendProposals(dir: string, refinerName: string, records: ProposalInput[]): void {
  if (records.length === 0) {
    return;
  }
  const file = proposalsFile(dir, refinerName);
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, records.map((record) => `${JSON.stringify(record)}\n`).join(""));
}

export function readProposals(dir: string, refinerName: string): ProposalRecord[] {
  const file = proposalsFile(dir, refinerName);
  if (!existsSync(file)) {
    return [];
  }
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .flatMap((line) => {
      const record = ProposalRecord.safeParse(parseJson(line));
      return record.success ? [record.data] : [];
    });
}
