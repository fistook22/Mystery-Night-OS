import fs from "fs";
import path from "path";
import type { Scenario, TimelineEvent } from "../types";

const scenariosDir = path.join(process.cwd(), "scenarios");
const cache = new Map<string, { mtimeMs: number; scenario: Scenario }>();

/** Catches typos in scenario files at load time instead of mid-party. */
export function validateScenario(s: Scenario): string[] {
  const problems: string[] = [];
  const ids = new Set(s.characters?.map((c) => c.id));
  if (!s.id || !s.title) problems.push("missing id or title");
  if (!s.characters?.length) problems.push("no characters");
  if (!s.timeline?.length) problems.push("no timeline events");
  if (!ids.has(s.resolution?.murderer)) problems.push(`resolution.murderer "${s.resolution?.murderer}" is not a character id`);
  for (const evt of s.timeline ?? []) {
    for (const b of evt.buzzEvents ?? []) {
      if (!ids.has(b.characterId)) problems.push(`${evt.id}: buzz for unknown character "${b.characterId}"`);
    }
    if (evt.callEvent && !ids.has(evt.callEvent.characterId)) {
      problems.push(`${evt.id}: call for unknown character "${evt.callEvent.characterId}"`);
    }
  }
  if ((s.timeline ?? []).filter((e) => e.isReveal).length > 1) problems.push("more than one event has isReveal");
  return problems;
}

export function loadScenario(id: string): Scenario {
  if (!/^[a-z0-9-]+$/i.test(id)) throw new Error(`Invalid scenario id: ${id}`);
  const filePath = path.join(scenariosDir, `${id}.json`);
  if (!fs.existsSync(filePath)) throw new Error(`Scenario not found: ${id}`);

  const { mtimeMs } = fs.statSync(filePath);
  const cached = cache.get(id);
  if (cached && cached.mtimeMs === mtimeMs) return cached.scenario;

  const scenario = JSON.parse(fs.readFileSync(filePath, "utf-8")) as Scenario;
  const problems = validateScenario(scenario);
  if (problems.length) throw new Error(`Scenario ${id} has problems:\n- ${problems.join("\n- ")}`);
  cache.set(id, { mtimeMs, scenario });
  return scenario;
}

/** The reveal is the event marked isReveal, or the last event if none is marked. */
export function isRevealEvent(scenario: Scenario, event: TimelineEvent): boolean {
  const hasFlag = scenario.timeline.some((e) => e.isReveal);
  return hasFlag ? !!event.isReveal : event === scenario.timeline[scenario.timeline.length - 1];
}

export function listScenarios() {
  if (!fs.existsSync(scenariosDir)) return [];
  return fs
    .readdirSync(scenariosDir)
    .filter((f) => f.endsWith(".json"))
    .flatMap((f) => {
      try {
        const s = loadScenario(path.basename(f, ".json"));
        return [{ id: s.id, title: s.title, genre: s.genre, minPlayers: s.minPlayers, maxPlayers: s.maxPlayers, durationMinutes: s.durationMinutes }];
      } catch (err) {
        console.error(`[Scenario] Skipping ${f}: ${(err as Error).message}`);
        return [];
      }
    });
}
