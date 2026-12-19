import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { optionsText } from "./proposals.ts";
import type { GroupedProposal, RegistryStats, WatchedGroup } from "./registry.ts";
import { recordReport } from "./unread.ts";
import { beforeParticle } from "./user.ts";

type ReportSection = {
  refiner: string;
  proposals: GroupedProposal[];
  watch: WatchedGroup[];
  stats: RegistryStats | null;
};

export function writeReport(dir: string, repo: string, sections: ReportSection[], now: Date): string | null {
  const filled = sections.filter((section) => section.proposals.length > 0 || section.watch.length > 0);
  if (filled.length === 0) {
    return null;
  }
  const date = now.toLocaleDateString("sv-SE");
  const time = now.toTimeString().slice(0, 5);
  const reportsDir = join(dir, "reports");
  const file = join(reportsDir, `${date}.md`);
  mkdirSync(reportsDir, { recursive: true });

  const header = existsSync(file) ? [] : [`# ${beforeParticle(repo)}の改善提案（${date}）`, ""];
  const body = filled.flatMap((section) => [
    `## ${section.refiner}（${time} の実行）`,
    "",
    ...section.proposals.flatMap((proposal) => [
      `### ${proposal.title}`,
      "",
      `根拠: ${evidence(proposal)}`,
      "",
      optionsText(proposal.change, proposal.options),
      "",
    ]),
    ...(section.watch.length === 0
      ? []
      : [
          "### 様子を見る指示",
          "",
          "判定に回る条件にまだ当たっていない指示です。同じ指示がさらに出ると判定します。",
          "",
          ...section.watch.map((group) => `- ${group.id} ${group.summary}（${group.count} 件・${group.sessions} セッション）`),
          "",
        ]),
    ...(section.proposals.length === 0 || section.stats === null || section.stats.judged === 0 ? [] : [statsLine(section.stats), ""]),
  ]);
  appendFileSync(file, `${[...header, ...body].join("\n")}\n`);
  const proposals = filled.reduce((sum, section) => sum + section.proposals.length, 0);
  if (proposals > 0) {
    recordReport(dir, { at: now.toISOString(), report: file, proposals });
  }
  return file;
}

function evidence(proposal: GroupedProposal): string {
  if (proposal.groups.length === 0) {
    return "なし";
  }
  return proposal.groups
    .map(
      (group) =>
        `${group.id} の ${group.observation_ids.length} 件・${group.sessions} セッション（${group.observation_ids.map((id) => `\`${id}\``).join(", ")}）`,
    )
    .join("、");
}

function statsLine(stats: RegistryStats): string {
  const adopted =
    stats.trackable === 0
      ? ""
      : `取り入れたかを確かめる提案 ${stats.trackable} 件のうち、取り入れ済みは ${stats.resolved} 件（${Math.round((stats.resolved / stats.trackable) * 100)}%）です。`;
  return `これまでに判定した指示のまとまりは ${stats.judged} 件です。${adopted}`;
}
