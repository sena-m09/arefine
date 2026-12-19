import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { parseJson } from "./jsonl.ts";
import { writeJsonAtomic } from "./progress.ts";

const ProposalKey = z.object({ at: z.string(), title: z.string(), option: z.number().int().nullable().default(null) });
export type ProposalKey = z.infer<typeof ProposalKey>;

const PublishedRecord = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("skipped"),
    at: z.string(),
    proposal: ProposalKey,
    groups: z.array(z.string()),
    reason: z.string(),
  }),
  z.object({
    kind: z.enum(["issue", "pr"]),
    at: z.string(),
    proposal: ProposalKey,
    groups: z.array(z.string()),
    target: z.string(),
    number: z.number().int(),
    url: z.string(),
    state: z.enum(["open", "adopted", "rejected"]),
  }),
]);
export type PublishedRecord = z.infer<typeof PublishedRecord>;

const PublishedFile = z.object({ items: z.array(PublishedRecord) });

function publishedFile(dir: string, refinerName: string): string {
  return join(dir, "refiners", refinerName, "published.json");
}

export function readPublished(dir: string, refinerName: string): PublishedRecord[] {
  const file = publishedFile(dir, refinerName);
  if (!existsSync(file)) {
    return [];
  }
  const published = PublishedFile.safeParse(parseJson(readFileSync(file, "utf8")));
  if (!published.success) {
    throw new Error(
      `${file} を読めません。\nこのファイルを削除すると、これまでに出した提案を忘れ、同じ提案の issue や PR をもう一度出します。`,
    );
  }
  return published.data.items;
}

export function writePublished(dir: string, refinerName: string, items: PublishedRecord[]): void {
  writeJsonAtomic(publishedFile(dir, refinerName), { items });
}

export function rejectedGroups(dir: string, refinerName: string): Set<string> {
  const records = readPublished(dir, refinerName).flatMap((record) => (record.kind === "skipped" ? [] : [record]));
  const byProposal = Map.groupBy(records, (record) => JSON.stringify([record.proposal.at, record.proposal.title]));
  return new Set(
    [...byProposal.values()]
      .filter((siblings) => siblings.every((record) => record.state === "rejected"))
      .flatMap((siblings) => siblings.flatMap((record) => record.groups)),
  );
}

export function sameProposal(record: PublishedRecord, proposal: ProposalKey): boolean {
  return record.proposal.at === proposal.at && record.proposal.title === proposal.title && record.proposal.option === proposal.option;
}
