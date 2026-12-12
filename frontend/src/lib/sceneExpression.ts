import type { ChatMessage, CustomScene } from "./api";
import { getAuthGeneration, subscribeAuthGeneration } from "./authToken";

// Only an opaque key travels in browser history. The selected phrase is
// checkpointed separately as part of the owner's conversation draft.
let selected: { key: string; sceneId: string; custom: CustomScene | null; expression: string } | undefined;
subscribeAuthGeneration(() => { selected = undefined; });

export function selectExpression(key: string, sceneId: string, custom: CustomScene | null, expression: string | null, generation: number) {
  if (generation !== getAuthGeneration()) return;
  selected = expression ? { key, sceneId, custom, expression } : undefined;
}

export function selectedExpression(key: unknown, sceneId: string, custom: CustomScene | null) {
  return selected && key === selected.key && sceneId === selected.sceneId && custom === selected.custom
    ? selected.expression : undefined;
}

function phrase(value: string) {
  return value.normalize("NFKC").toLowerCase().replace(/’/g, "'").match(/[a-z0-9]+(?:'[a-z]+)?/g)?.join(" ");
}

export function usedExpression(messages: ChatMessage[], expression: string) {
  const target = phrase(expression);
  return !!target && messages.some(message => message.role === "user" &&
    ` ${phrase(message.content) ?? ""} `.includes(` ${target} `));
}
