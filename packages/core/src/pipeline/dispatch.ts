import { existsSync } from "node:fs";
import { z } from "zod";
import type { Llm } from "../llm/claude.ts";
import type { Budget } from "./budget.ts";
import { parseJson, readNewLineEntries } from "./jsonl.ts";
import { Observation, observationsFile, readObservations } from "./observation.ts";
import { readProgress, writeProgress } from "./progress.ts";
import { rejectedGroups } from "./published.ts";
import { ProposalOption } from "./proposals.ts";
import type { Refiner } from "./refiners.ts";
import { requestGrouping } from "./group.ts";
import { EMPTY_REGISTRY, applyGrouping, applyJudgments, readRegistry, registryStats } from "./registry.ts";
import type { Group, GroupedProposal, Registry, RegistryStats, WatchedGroup } from "./registry.ts";

const MAX_OBSERVATIONS = 100;
const READ_ONLY_TOOLS = ["Read", "Grep", "Glob"];

const CONTRACT = `## aRefine から渡すものと返してほしいもの

入力には、提案先、作業フォルダ、提案の置き場、この観点の設定、判定に回す条件、指示のまとまり、今回まとまりに入った observation の一覧が入っています。
提案先は、リポジトリか、ユーザー単位の設定のどちらかです。ユーザー単位の設定への提案では、observation はいろいろなリポジトリから集めた、どのリポジトリでも通用するとされた指示で、作業フォルダはユーザー単位の設定を管理しているリポジトリです。
observation は、人間が AI に出した修正指示を 1 件ずつまとめたもので、group は入ったまとまりの id、repo はその指示が出たリポジトリ（分からなければ null）、cwd はその指示が出たときの作業フォルダです。
stated_as_rule が true の observation は、人間が「今後は」「必ず」のように、これから先も守るルールとして言い切った指示です。
risk_kind が null でない observation は、AI が反すると取り返しのつかない操作や情報の漏れにつながる指示です。data-loss（データや履歴が消える・書き換わる）、leak（秘密情報や外に出せない情報が手元の外に出る）、outbound（手元の外に反映・送信される）のどれに当たるかを表します。
landed は、その指示が AI に通ったかです。yes は AI が直して人間が言い直さなかったもの、no は人間が同じ点を言い直したり自分で引き取ったりしたもの、unknown は後のやり取りがなく分からないものです。
指示のまとまりは、中身が同じ指示の observation を、実行をまたいで集めたものです。
判定に回すまとまりと、前に判定したまとまりだけを渡します。判定に回すかは、この観点の refiner.yaml の judge に書いた条件（件数・observation の印・判定し直す件数）で aRefine が決め、due に入れます。
id（I-001 など）、指示の中身の 1 文（summary）、これまでの件数（count）、observation が出たリポジトリの一覧（repos。分からないものは null）、今回入った件数（added）、判定に回すか（due）と、前の実行で入った分も含めた observation の集計を持ちます。集計は、landed ごとの件数（landed）、risk_kind ごとの件数（risk_kinds）です。
前に判定したまとまりには、判定した日時（judged_at）、そのときの件数（count_at_judgment）、取り入れられたかを確かめる対象か（trackable）、取り入れを確かめた日時（resolved_at）、この観点が残した記録（state）も付きます。
作業フォルダがあるときは、Read・Grep・Glob でそのリポジトリのファイルを読めます。ファイルは書き換えません。
提案の置き場は、利用者が提案を置いてほしいと指定した、作業フォルダの中のフォルダです。指定があれば、そのフォルダのファイルで実現できる提案はそこに置き、そこでは実現できない提案だけほかの場所を選びます。

返すもの：
- judgments：今回判定したまとまり。group はまとまりの id です。state には、この観点が次の判定で使う記録を入れます。aRefine は state の中身を読まずに保存し、次の実行でそのまま渡します。trackable は、提案が取り入れられたかを次の判定で確かめられるなら true にします
- resolved：前に判定したまとまりのうち、提案が取り入れられたと確かめられたものの id
- proposals：提案。title は提案を一言で表す見出し、groups は根拠にしたまとまりの id、change は Markdown で書いた、どの入れ方にも共通する説明です。options は入れ方で、1 つに決まるなら 1 つ、人が選ぶ必要があるなら候補をすべて並べます。options の label は入れ方を一言で表す名前、change はその入れ方の Markdown の説明、files はその入れ方で書き換えたり新しく作ったりするファイルの絶対パスです。作業フォルダの外のファイル（ユーザー単位の設定など）も書きます。change と options の change は、つなげてそのまま人が読むレポートに載ります。入れ方が 1 つか 2 つなら入れ方ごとに PR を、3 つ以上なら 1 つの issue を出します。loosens_approval は、提案どおりに直すと、AI が人の承認や確認を待たずに進める範囲が広がるなら true にします（確認なしで PR を作ってよいと書く、確認を求める決まりを消す、など）
提案することがなければ proposals は空にします。`;

const RefinerOutput = z.object({
  judgments: z.array(
    z.object({
      group: z.string(),
      trackable: z.boolean(),
      state: z.record(z.string(), z.unknown()),
    }),
  ),
  resolved: z.array(z.string()),
  proposals: z.array(
    z.object({
      title: z.string().min(1),
      groups: z.array(z.string()),
      change: z.string().min(1),
      options: z.array(ProposalOption).min(1),
      loosens_approval: z.boolean(),
    }),
  ),
});
export type RefinerOutput = z.infer<typeof RefinerOutput>;

export type DispatchResult = {
  observations: number;
  due: number;
  watch: WatchedGroup[];
  proposals: GroupedProposal[];
  workdir: string | null;
  pending: number;
  costUsd: number;
  error: string | null;
  advanceTo: number | null;
  registry: Registry | null;
  stats: RegistryStats | null;
};

export type DispatchTarget = {
  label: string;
  checkout: string | null;
  proposeTo: string | null;
  accepts: (observation: Observation) => boolean;
};

export function dispatchRepo(
  dir: string,
  target: DispatchTarget,
  refiner: Refiner,
  llm: Llm,
  budget: Budget,
  now: Date,
  onStart: (observations: number) => void = () => {},
): DispatchResult {
  const file = observationsFile(dir);
  const empty = {
    observations: 0,
    due: 0,
    watch: [],
    workdir: null,
    proposals: [],
    pending: 0,
    costUsd: 0,
    error: null,
    advanceTo: null,
    registry: null,
    stats: null,
  };
  if (!existsSync(file)) {
    return empty;
  }
  const saved = readRegistry(dir, refiner.name);
  const registry = saved ?? EMPTY_REGISTRY;
  const offset = saved === null ? 0 : (readProgress(dir).dispatched[refiner.name] ?? 0);
  const alreadyGrouped = new Set(registry.groups.flatMap((group) => group.observation_ids));
  const leftover = new Set(registry.unassigned.filter((id) => !alreadyGrouped.has(id)));
  const carried = leftover.size === 0 ? [] : readObservations(dir).filter((observation) => leftover.has(observation.id));

  const entries = readNewLineEntries(file, offset).entries;
  const batch = entries.slice(0, Math.max(0, MAX_OBSERVATIONS - carried.length));
  const advanceTo = batch.at(-1)?.end ?? null;
  const pending = entries.length - batch.length;
  const fresh = batch
    .flatMap((entry) => {
      const observation = Observation.safeParse(parseJson(entry.text));
      return observation.success ? [observation.data] : [];
    })
    .filter((observation) => !alreadyGrouped.has(observation.id) && !leftover.has(observation.id));
  const observations = [...carried, ...fresh]
    .filter((observation) => refiner.inputs.includes(observation.source) && target.accepts(observation))
    .map((observation, i) => ({ key: `o${i + 1}`, observation }));

  if (observations.length === 0) {
    return { ...empty, pending, advanceTo, registry: advanceTo === null ? null : { ...registry, unassigned: [] } };
  }
  if (budget.exhausted) {
    return { ...empty, pending: entries.length + carried.length };
  }

  onStart(observations.length);
  const grouping = requestGrouping(
    llm,
    budget,
    registry,
    observations.map(({ key, observation }) => ({ key, summary: observation.summary })),
  );
  const failed = { ...empty, pending: entries.length + carried.length, costUsd: grouping.costUsd };
  if (!grouping.ok) {
    return { ...failed, error: grouping.error };
  }
  const grouped = applyGrouping(
    registry,
    observations.map(({ key, observation }) => ({ key, id: observation.id })),
    grouping.output,
  );
  const added = observations.flatMap(({ observation }) => {
    const group = grouped.groupOf.get(observation.id);
    return group === undefined ? [] : [{ group, observation }];
  });
  if (added.length === 0) {
    return {
      ...empty,
      pending: pending + grouped.registry.unassigned.length,
      costUsd: grouping.costUsd,
      advanceTo,
      registry: grouped.registry,
    };
  }
  const addedTo = Map.groupBy(added, ({ group }) => group);
  const rejected = rejectedGroups(dir, refiner.name);
  const due = new Set(
    grouped.registry.groups
      .filter((group) => !rejected.has(group.id))
      .filter((group) => isDue(group, (addedTo.get(group.id) ?? []).map(({ observation }) => observation), refiner.judge))
      .map((group) => group.id),
  );
  const known = new Map(readObservations(dir).map((observation) => [observation.id, observation]));
  const sessionsOf = (group: Group) =>
    new Set(group.observation_ids.flatMap((id) => known.get(id)?.ref.session ?? [])).size;
  const watch = grouped.registry.groups
    .filter((group) => addedTo.has(group.id) && group.judged_at === null && !due.has(group.id))
    .map((group) => ({ id: group.id, summary: group.summary, count: group.observation_ids.length, sessions: sessionsOf(group) }));
  if (due.size === 0) {
    return {
      ...empty,
      observations: observations.length,
      watch,
      pending: pending + grouped.registry.unassigned.length,
      costUsd: grouping.costUsd,
      advanceTo,
      registry: grouped.registry,
      stats: registryStats(grouped.registry),
    };
  }
  if (budget.exhausted) {
    return { ...failed, error: null };
  }

  const shown = grouped.registry.groups.filter((group) => due.has(group.id) || group.judged_at !== null);
  const shownIds = new Set(shown.map((group) => group.id));
  const cwd = target.checkout ?? added.toReversed().find(({ observation }) => existsSync(observation.cwd))?.observation.cwd;
  const result = llm({
    system: `${refiner.skill}\n\n${CONTRACT}`,
    prompt: [
      `提案先: ${target.label}`,
      `作業フォルダ: ${cwd ?? "なし（ファイルは読めません）"}`,
      `提案の置き場: ${target.proposeTo ?? "指定なし"}`,
      `観点の設定: ${JSON.stringify(refiner.settings)}`,
      `判定に回す条件: ${JSON.stringify(refiner.judge)}`,
      "指示のまとまり:",
      ...shown.map((group) => JSON.stringify(groupForPrompt(group, addedTo.get(group.id)?.length ?? 0, due.has(group.id), known))),
      "今回まとまりに入った observation:",
      ...added
        .filter(({ group }) => shownIds.has(group))
        .map(({ group, observation }) => JSON.stringify(observationForPrompt(group, observation))),
    ].join("\n"),
    schema: z.toJSONSchema(RefinerOutput),
    maxBudgetUsd: budget.limitUsd,
    ...(cwd === undefined ? {} : { cwd, tools: READ_ONLY_TOOLS }),
  });
  budget.charge(result.costUsd);
  const costUsd = grouping.costUsd + result.costUsd;
  if (!result.ok) {
    return { ...failed, costUsd, error: result.error };
  }
  const output = RefinerOutput.safeParse(result.output);
  if (!output.success) {
    return { ...failed, costUsd, error: `観点 ${refiner.name} の出力が想定した形式ではありません` };
  }
  const judged = applyJudgments(grouped.registry, output.data, now, known);
  return {
    observations: observations.length,
    due: due.size,
    watch,
    proposals: judged.proposals,
    workdir: cwd ?? null,
    pending: pending + judged.registry.unassigned.length,
    costUsd,
    error: null,
    advanceTo,
    registry: judged.registry,
    stats: registryStats(judged.registry),
  };
}

function isDue(group: Group, added: readonly Observation[], judge: Refiner["judge"]): boolean {
  if (added.length === 0) {
    return false;
  }
  const count = group.observation_ids.length;
  if (group.judged_at !== null) {
    return count - (group.count_at_judgment ?? 0) >= judge.rejudge_after;
  }
  const flagged = added.some((observation) =>
    judge.flags.some((flag) => (flag === "stated_as_rule" ? observation.stated_as_rule : observation.risk_kind !== null)),
  );
  return count >= judge.threshold || flagged;
}

function groupForPrompt(group: Group, added: number, due: boolean, known: ReadonlyMap<string, Observation>) {
  const members = group.observation_ids.flatMap((id) => known.get(id) ?? []);
  const countOf = <T>(values: T[], value: T) => values.filter((item) => item === value).length;
  const landed = members.map((observation) => observation.landed);
  const risks = members.map((observation) => observation.risk_kind);
  const base = {
    id: group.id,
    summary: group.summary,
    count: group.observation_ids.length,
    repos: [...new Set(members.map((observation) => observation.repo))].toSorted((a, b) => (a ?? "").localeCompare(b ?? "")),
    added,
    due,
    landed: { yes: countOf(landed, "yes"), no: countOf(landed, "no"), unknown: countOf(landed, "unknown") },
    risk_kinds: { "data-loss": countOf(risks, "data-loss"), leak: countOf(risks, "leak"), outbound: countOf(risks, "outbound") },
  };
  return group.judged_at === null
    ? base
    : {
        ...base,
        judged_at: group.judged_at,
        count_at_judgment: group.count_at_judgment,
        trackable: group.trackable,
        resolved_at: group.resolved_at,
        state: group.state,
      };
}

function observationForPrompt(group: string, observation: Observation) {
  const { id: _id, ref: _ref, scope: _scope, invocations: _invocations, ...rest } = observation;
  return { group, ...rest };
}

export function markDispatched(dir: string, refinerName: string, offset: number): void {
  const progress = readProgress(dir);
  writeProgress(dir, { ...progress, dispatched: { ...progress.dispatched, [refinerName]: offset } });
}
