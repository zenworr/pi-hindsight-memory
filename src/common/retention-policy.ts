import fs from "node:fs/promises";
import path from "node:path";
import { packageRoot } from "./package-root.js";

let mission: Promise<string> | undefined;

export function expectedRetainMission(): Promise<string> {
  return mission ??= fs.readFile(path.join(packageRoot(), "deploy/compose/bank-config.json"), "utf8")
    .then((text) => (JSON.parse(text) as { bank: { retain_mission: string } }).bank.retain_mission);
}
