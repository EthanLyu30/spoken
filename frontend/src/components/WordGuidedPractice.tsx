import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import type { Word } from "../lib/api";
import { matchesReviewAnswer, reviewPrompt, usableReviewTranslation } from "../lib/wordReview";
import { Button } from "./ui/Button";

function expressionScaffold(word: Word) {
  // Mask part of the expression itself, even when the review uses an example sentence.
  const cloze = reviewPrompt({ ...word, kind: "sentence" }, "cloze");
  if (cloze) return cloze;

  const reference = word.text.trim();
  const expression = reference.replace(/[.!?]+$/, "") || reference;
  const before = expression.match(/^\S+\s+(?=\S)/u)?.[0] ?? expression.match(/^\p{L}(?=\p{L})/u)?.[0] ?? "";
  return { prompt: `${before}____${reference.slice(expression.length)}`, answer: expression.slice(before.length) };
}

export function WordGuidedPractice({ word, prompt, onDone, onDefer }: {
  word: Word; prompt: string; onDone: () => void; onDefer: () => void;
}) {
  const [recalling, setRecalling] = useState(false);
  const [showReference, setShowReference] = useState(false);
  const [input, setInput] = useState("");
  const [wrong, setWrong] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  const id = useId();
  const scaffold = expressionScaffold(word);
  const meaning = [prompt, word.review_translation ?? "", word.meaning]
    .map(value => value.trim()).find(value => usableReviewTranslation(value, word.text));
  const cloze = reviewPrompt(word, "cloze");
  // An external example can stay as context. An inline cloze is the scaffold being withdrawn.
  const example = cloze?.prompt !== scaffold.prompt ? cloze?.prompt : undefined;
  const cue = meaning ?? example;

  useEffect(() => { field.current?.focus({ preventScroll: true }); }, [recalling]);

  function changeStep(next: boolean) {
    setInput("");
    setWrong(false);
    setShowReference(false);
    setRecalling(next);
  }

  function checkAnswer(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!input.trim()) return;
    if (!matchesReviewAnswer(input, recalling ? word.text : scaffold.answer)) {
      setWrong(true);
      return;
    }
    if (recalling) {
      onDone();
      return;
    }
    changeStep(true);
  }

  return <form className="wordbag-review-output" onSubmit={checkAnswer}>
    <p className="wordbag-attempt" role="status"><strong>{recalling ? "收起提示，完整回忆" : "先补全关键部分"}</strong></p>
    {cue && <p id={`${id}-cue`} className="wordbag-review-prompt" lang={meaning ? "zh-CN" : "en"}>{cue}</p>}
    {!recalling && <p id={`${id}-scaffold`} className="wordbag-review-prompt wordbag-guided-scaffold" lang="en">{scaffold.prompt}</p>}
    {!recalling && showReference && <p className="wordbag-reference" lang="en">{word.text}</p>}
    <label>{recalling ? "输入完整英文" : "补全空白"}
      <input ref={field} value={input} lang="en" autoComplete="off" spellCheck={false} enterKeyHint="done" maxLength={1200}
        aria-invalid={wrong || undefined}
        aria-describedby={[cue && `${id}-cue`, !recalling && `${id}-scaffold`, wrong && `${id}-error`].filter(Boolean).join(" ") || undefined}
        onChange={event => { setInput(event.target.value); setWrong(false); }} />
    </label>
    {wrong && <p id={`${id}-error`} role="alert" className="wordbag-guided-error">
      {recalling ? "和原表达不同，再试着写一次。" : "这部分还不对，再试一次。"}
    </p>}
    <div className="wordbag-output-actions">
      <Button type="submit" disabled={!input.trim()}>检查答案</Button>
      {recalling ? <Button type="button" variant="soft" onClick={() => changeStep(false)}>回看填空提示</Button>
        : <Button type="button" variant="soft" aria-expanded={showReference} onClick={() => setShowReference(value => !value)}>
          {showReference ? "收起参考表达" : "查看参考表达"}
        </Button>}
      <Button type="button" variant="ghost" onClick={onDefer}>稍后再练</Button>
    </div>
  </form>;
}
