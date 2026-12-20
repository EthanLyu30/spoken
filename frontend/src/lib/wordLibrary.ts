import { getScenario } from "../data/scenarios";
import type { Word, WordPage } from "./api";
import { familiarityOf, isLearningWord, reviewDueAt, reviewModeForWord, type ReviewMode } from "./wordReview";

export const unclassified = "未分类";
export const topicOf = (word: Word) => word.topic || getScenario(word.scenario_id)?.titleZh ||
  (word.scenario_id === "custom" ? "自定义场景" : unclassified);
export const kindOf = (word: Word) => word.kind === "sentence" ? "sentence" : "word";
export const awaitingLearning = (word: Word) => !word.mastered && isLearningWord(word);
export const dueTime = (word: Word) => reviewDueAt(word.due_at)?.getTime() ?? 0;
export const searchTerm = (text: string) => text.normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " ");

export function indexLibrary(words: Word[], declaredTopics: string[], page?: WordPage | null) {
  const all = words.filter(word => word.id > 0);
  const topicCounts = new Map<string, number>();
  const searchIndex = new Map<number, string>();
  const inferredTopics = new Set<string>();
  for (const group of page?.topics ?? []) {
    topicCounts.set(group.name, group.count);
    if (group.inferred) inferredTopics.add(group.name);
  }
  for (const word of all) {
    const topic = topicOf(word);
    if (!page) {
      topicCounts.set(topic, (topicCounts.get(topic) ?? 0) + 1);
      if (!word.topic) inferredTopics.add(topic);
    }
    const scene = getScenario(word.scenario_id);
    const origin = word.source?.key === "daily" ? "每日金句" : word.source?.title;
    searchIndex.set(word.id, [word.text, word.meaning, word.example, word.review_translation, topic,
      scene?.titleZh, scene?.title, word.scenario_id, origin, word.source?.previous_partner_message]
      .map(value => value ? searchTerm(value) : "").join("\n"));
  }
  const topics = [...new Set([...declaredTopics, ...topicCounts.keys(), unclassified])]
    .sort((a, b) => a === unclassified ? 1 : b === unclassified ? -1 : a.localeCompare(b, "zh-CN"));
  const removableTopics = new Set(declaredTopics);
  for (const topic of topicCounts.keys()) {
    if (topic !== unclassified && topic !== "全部收藏" && !inferredTopics.has(topic)) removableTopics.add(topic);
  }
  return { all, topicCounts, topics, removableTopics, searchIndex };
}

export function studyPlan(active: Word[], includeMastered: boolean, preferred: ReviewMode | null, now: number) {
  const eligible = active.filter(word => !word.mastered || includeMastered);
  const newWords = eligible.filter(awaitingLearning);
  const learned = eligible.filter(word => !isLearningWord(word)).map(word => ({ word, due: dueTime(word) }))
    .sort((a, b) => a.due - b.due || a.word.id - b.word.id);
  const due = learned.filter(item => !item.word.mastered && item.due <= now).map(item => item.word);
  const early = learned.filter(item => familiarityOf(item.word) !== "forgot" || item.due <= now).map(item => item.word);
  const nextDue = learned.find(item => !item.word.mastered && item.due > now)?.word;
  const candidates = newWords.length ? newWords : due.length ? due : early;
  const mode = preferred ?? (["translate", "cloze"] as const).find(option =>
    candidates.some(word => reviewModeForWord(word, option) === option)) ?? "flip";
  const recallCount = mode === "flip" ? 0 : eligible.filter(word => reviewModeForWord(word, mode) === "flip").length;
  return { newWords, due, early, nextDue, mode, recallCount };
}
