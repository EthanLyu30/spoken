import { getScenario } from "../data/scenarios";
import type { CustomScene, Word, WordCollectionOrigin } from "./api";

/** An absent key can be collected. A null value needs an explicit row choice. */
export function savedExpressions(words: Word[], origin: string | null) {
  const byText = new Map<string, Word[]>();
  for (const word of words) {
    const rows = byText.get(word.text);
    if (rows) rows.push(word);
    else byText.set(word.text, [word]);
  }
  const saved = new Map<string, Word | null>();
  for (const [text, rows] of byText) {
    const only = rows.length === 1 ? rows[0] : undefined;
    if (only && !only.scenario_id && !only.source?.key) {
      saved.set(text, only);
      continue;
    }
    // A custom scene's ID alone cannot identify the original scene snapshot.
    const matches = rows.filter(row => origin !== "custom" && (row.source?.key || row.scenario_id) === origin);
    saved.set(text, matches.length === 1 ? matches[0] : null);
  }
  return saved;
}

export function sceneWordOrigin(scenarioId?: string | null, custom?: CustomScene | null, previous?: string): WordCollectionOrigin | undefined {
  if (!scenarioId || (scenarioId !== "custom" && !getScenario(scenarioId))) return;
  const line = previous?.trim();
  return {
    scenario_id: scenarioId,
    ...(scenarioId === "custom" && custom ? { custom_scene: custom } : {}),
    ...(line ? { previous_partner_message: Array.from(line).slice(0, 800).join("") } : {}),
  };
}
