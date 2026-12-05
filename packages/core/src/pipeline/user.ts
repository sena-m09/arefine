import { appendFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { USER_DIR } from "../config/paths.ts";
import { observationsFile, readObservations } from "./observation.ts";

export const USER_LABEL = "ユーザー単位の設定";

export function beforeParticle(name: string): string {
  return /[\x21-\x7e]$/.test(name) ? `${name} ` : name;
}

export function userDir(home: string): string {
  return join(home, USER_DIR);
}

export function gatherUserObservations(home: string): number {
  const dir = userDir(home);
  const known = new Set(readObservations(dir).map((observation) => observation.id));
  const found = readdirSync(home, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name !== USER_DIR)
    .flatMap((entry) => readObservations(join(home, entry.name)))
    .filter((observation) => observation.scope === "user" && !known.has(observation.id));
  const gathered = [...new Map(found.map((observation) => [observation.id, observation])).values()].toSorted(
    (a, b) => Date.parse(a.at) - Date.parse(b.at),
  );
  if (gathered.length > 0) {
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
    appendFileSync(observationsFile(dir), gathered.map((observation) => `${JSON.stringify(observation)}\n`).join(""));
  }
  return gathered.length;
}
