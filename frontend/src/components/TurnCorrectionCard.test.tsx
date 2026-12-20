import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { getWords, lookupWords, postPronunciation, postTurnCorrection, postWord, type Word } from "../lib/api";
import { useWords } from "../store/words";
import { DictionaryProvider } from "./dictionary/DictionaryProvider";
import { TurnCorrectionCard } from "./TurnCorrectionCard";

vi.mock("../lib/api", () => ({
  postTurnCorrection: vi.fn(),
  postPronunciation: vi.fn(),
  getWords: vi.fn(),
  lookupWords: vi.fn(),
  postWord: vi.fn(),
}));

vi.mock("../lib/speech", () => ({
  speakText: vi.fn(() => ({ done: Promise.resolve(), stop: vi.fn() })),
}));

const correction = {
  original: "I very like it",
  natural: false,
  suggestion: "I really like it.",
  issues: [
    {
      kind: "grammar" as const,
      original: "very like",
      replacement: "really like",
      note: "用 really 修饰动词。",
    },
  ],
  explanation: "换一个副词会更自然。",
};

const pronunciation = {
  overall: 78,
  accuracy: 80,
  fluency: 76,
  integrity: 90,
  standard: 75,
  words: [
    {
      word: "like",
      score: 62,
      phonemes: [{ label: "ay", ok: false }],
    },
  ],
};

function renderWithDictionary(ui: ReactNode) {
  return render(<DictionaryProvider>{ui}</DictionaryProvider>);
}

describe("TurnCorrectionCard", () => {
  beforeEach(() => {
    useWords.getState().reset();
    vi.mocked(getWords).mockReset().mockResolvedValue([]);
    vi.mocked(lookupWords).mockReset().mockResolvedValue([]);
    vi.mocked(postWord).mockReset();
    vi.mocked(postTurnCorrection).mockReset();
    vi.mocked(postPronunciation).mockReset();
    vi.mocked(postTurnCorrection).mockResolvedValue(correction);
    vi.mocked(postPronunciation).mockResolvedValue(pronunciation);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("checks text only for a typed turn and caches the result", async () => {
    const user = userEvent.setup();
    renderWithDictionary(
      <TurnCorrectionCard
        scenarioId="cafe"
        text="I very like it"
        previousPartnerMessage="How is it?"
        meta={{ source: "typed" }}
        onUseSuggestion={vi.fn()}
      />,
    );

    await user.click(screen.getByRole("button", { name: "即时纠错" }));

    expect(
      (await screen.findAllByRole("button", { name: "查询 really" })).length,
    ).toBeGreaterThan(0);
    expect(screen.getByText("本句为文字输入，无法评测发音")).toBeInTheDocument();
    expect(postPronunciation).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "收起即时纠错" }));
    await user.click(screen.getByRole("button", { name: "即时纠错" }));
    expect(postTurnCorrection).toHaveBeenCalledTimes(1);
  });

  it("checks text and pronunciation for a voice turn", async () => {
    const user = userEvent.setup();
    const pcm = new ArrayBuffer(8);
    renderWithDictionary(
      <TurnCorrectionCard
        scenarioId="cafe"
        text="I very like it"
        previousPartnerMessage="How is it?"
        meta={{ source: "voice", spokenText: "I very like it", pcm }}
        onUseSuggestion={vi.fn()}
      />,
    );

    await user.click(screen.getByRole("button", { name: "即时纠错" }));

    expect(await screen.findByText("发音参考")).toBeInTheDocument();
    expect(screen.getByText("78")).toBeInTheDocument();
    expect(postPronunciation).toHaveBeenCalledWith("I very like it", pcm, expect.any(AbortSignal), "turn_correction");
  });

  it("assesses only the spoken fragment for mixed input", async () => {
    const user = userEvent.setup();
    const pcm = new ArrayBuffer(8);
    renderWithDictionary(
      <TurnCorrectionCard
        scenarioId="cafe"
        text="Could I get I very like it"
        previousPartnerMessage="What would you like?"
        meta={{ source: "mixed", spokenText: "I very like it", pcm }}
        onUseSuggestion={vi.fn()}
      />,
    );

    await user.click(screen.getByRole("button", { name: "即时纠错" }));
    await screen.findByText("发音参考");

    expect(postTurnCorrection).toHaveBeenCalledWith({
      scenario_id: "cafe",
      text: "Could I get I very like it",
      previous_partner_message: "What would you like?",
      custom: undefined,
    }, expect.any(AbortSignal));
    expect(postPronunciation).toHaveBeenCalledWith("I very like it", pcm, expect.any(AbortSignal), "turn_correction");
    expect(screen.getByText("评测语音片段：I very like it")).toBeInTheDocument();
  });

  it("keeps text correction visible when pronunciation fails", async () => {
    vi.mocked(postPronunciation).mockRejectedValue(new Error("ISE down"));
    const user = userEvent.setup();
    renderWithDictionary(
      <TurnCorrectionCard
        scenarioId="cafe"
        text="I very like it"
        previousPartnerMessage=""
        meta={{
          source: "voice",
          spokenText: "I very like it",
          pcm: new ArrayBuffer(8),
        }}
        onUseSuggestion={vi.fn()}
      />,
    );

    await user.click(screen.getByRole("button", { name: "即时纠错" }));

    expect(
      (await screen.findAllByRole("button", { name: "查询 really" })).length,
    ).toBeGreaterThan(0);
    expect(screen.getByText("发音评测失败，可单独重试")).toBeInTheDocument();
  });

  it("places the recommended sentence back into the composer", async () => {
    const onUseSuggestion = vi.fn();
    const user = userEvent.setup();
    renderWithDictionary(
      <TurnCorrectionCard
        scenarioId="cafe"
        text="I very like it"
        previousPartnerMessage=""
        meta={{ source: "typed" }}
        onUseSuggestion={onUseSuggestion}
      />,
    );

    await user.click(screen.getByRole("button", { name: "即时纠错" }));
    await user.click(await screen.findByRole("button", { name: "放入输入框" }));

    expect(onUseSuggestion).toHaveBeenCalledWith("I really like it.");
  });

  it("cancels unfinished work when collapsed and starts fresh requests on reopen", async () => {
    const signals: AbortSignal[] = [];
    vi.mocked(postTurnCorrection).mockImplementation((_payload, signal) => {
      signals.push(signal!); return new Promise(() => undefined);
    });
    vi.mocked(postPronunciation).mockImplementation((_text, _pcm, signal) => {
      signals.push(signal!); return new Promise(() => undefined);
    });
    const user = userEvent.setup();
    renderWithDictionary(
      <TurnCorrectionCard scenarioId="cafe" text="I very like it" previousPartnerMessage=""
        meta={{ source: "voice", spokenText: "I very like it", pcm: new ArrayBuffer(8) }} onUseSuggestion={vi.fn()} />,
    );
    await user.click(screen.getByRole("button", { name: "即时纠错" }));
    await user.click(screen.getByRole("button", { name: "收起即时纠错" }));
    expect(signals).toHaveLength(2);
    expect(signals.every(signal => signal.aborted)).toBe(true);

    await user.click(screen.getByRole("button", { name: "即时纠错" }));
    expect(postTurnCorrection).toHaveBeenCalledTimes(2);
    expect(postPronunciation).toHaveBeenCalledTimes(2);
  });

  it("reports bounded click-to-result metrics with the original interaction", async () => {
    const samples: Record<string, unknown>[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      if (url.includes("/api/telemetry/client")) samples.push(JSON.parse(String(init.body)));
      return new Response(null, { status: 202 });
    }));
    const user = userEvent.setup();
    renderWithDictionary(
      <TurnCorrectionCard scenarioId="cafe" text="I very like it" previousPartnerMessage=""
        meta={{ source: "voice", spokenText: "I very like it", pcm: new ArrayBuffer(8), interactionId: "a".repeat(32) }} onUseSuggestion={vi.fn()} />,
    );
    await user.click(screen.getByRole("button", { name: "即时纠错" }));
    await screen.findByText("发音参考");
    await vi.waitFor(() => expect(samples).toHaveLength(1));
    expect(samples[0]).toMatchObject({ operation: "pronunciation.click_to_result", entry: "turn_correction", audio_bytes: 8, interaction_id: "a".repeat(32), outcome: "ok" });
    expect(JSON.stringify(samples)).not.toContain("I very like it");
  });

  it("makes the recommended sentence available for word lookup", async () => {
    const user = userEvent.setup();
    renderWithDictionary(
      <TurnCorrectionCard
        scenarioId="cafe"
        text="I very like it"
        previousPartnerMessage=""
        meta={{ source: "typed" }}
        onUseSuggestion={vi.fn()}
      />,
    );

    await user.click(screen.getByRole("button", { name: "即时纠错" }));

    expect(
      (await screen.findAllByRole("button", { name: "查询 really" })).length,
    ).toBeGreaterThan(0);
  });

  it("saves one complete corrected airport sentence and identifies it after reloading the word bag", async () => {
    const original = "I'm flying to the united state.";
    const suggestion = "I'm flying to the United States.";
    const saved: Word = { id: 7, text: suggestion, example: suggestion, meaning: "我飞往美国。",
      scenario_id: "airport", kind: "sentence", mastered: false, created_at: "2026-11-25T08:00:00" };
    let complete!: (word: Word) => void;
    vi.mocked(postWord).mockReturnValueOnce(new Promise(resolve => { complete = resolve; }));
    vi.mocked(postTurnCorrection).mockResolvedValue({ ...correction, original, suggestion });
    const card = <TurnCorrectionCard scenarioId="airport" text={original} previousPartnerMessage="Where are you flying today?"
      meta={{ source: "typed" }} onUseSuggestion={vi.fn()} />;
    const user = userEvent.setup();
    const firstView = renderWithDictionary(card);
    expect(screen.queryByRole("button", { name: /收藏/ })).not.toBeInTheDocument();
    expect(lookupWords).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "即时纠错" }));
    const heading = await screen.findByText("推荐表达");
    expect(getWords).not.toHaveBeenCalled();
    expect(lookupWords).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ texts: [suggestion] }), expect.any(AbortSignal),
    );
    await user.dblClick(within(heading.parentElement!).getByRole("button", { name: "收藏推荐表达" }));
    expect(postWord).toHaveBeenCalledExactlyOnceWith({ text: suggestion, example: suggestion, scenario_id: "airport", kind: "sentence",
      previous_partner_message: "Where are you flying today?" });
    expect(screen.getByRole("button", { name: "收藏中…" })).toBeDisabled();
    await act(async () => complete(saved));
    expect(screen.getByRole("button", { name: "已收藏" })).toBeDisabled();
    expect(useWords.getState().words).toEqual([saved]);

    firstView.unmount();
    useWords.getState().reset();
    vi.mocked(lookupWords).mockResolvedValueOnce([saved]);
    renderWithDictionary(card);
    await user.click(screen.getByRole("button", { name: "即时纠错" }));
    expect(await screen.findByRole("button", { name: "已收藏" })).toBeDisabled();
    expect(useWords.getState().words).toEqual([saved]);
    expect(postWord).toHaveBeenCalledTimes(1);
  });

  it("lets the learner retry an unsaved natural expression", async () => {
    vi.mocked(postTurnCorrection).mockResolvedValue({ ...correction, natural: true,
      original: correction.suggestion, issues: [] });
    vi.mocked(postWord).mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({
      id: 4, text: correction.suggestion, example: correction.suggestion, meaning: "我很喜欢它。",
      scenario_id: "cafe", kind: "sentence", mastered: false, created_at: "2026-11-25T08:00:00",
    });
    const user = userEvent.setup();
    renderWithDictionary(<TurnCorrectionCard scenarioId="cafe" text={correction.suggestion} previousPartnerMessage=""
      meta={{ source: "typed" }} onUseSuggestion={vi.fn()} />);
    await user.click(screen.getByRole("button", { name: "即时纠错" }));
    await user.click(await screen.findByRole("button", { name: "收藏推荐表达" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("收藏失败");
    await user.click(screen.getByRole("button", { name: "收藏推荐表达" }));
    expect(await screen.findByRole("button", { name: "已收藏" })).toBeDisabled();
    expect(postWord).toHaveBeenCalledTimes(2);
  });

  it("attaches an already collected sentence to this turn only when the learner chooses it", async () => {
    const previous = { id: 23, text: correction.suggestion, example: correction.suggestion, meaning: "我很喜欢它。",
      scenario_id: "airport", kind: "sentence" as const, mastered: false, created_at: "2026-11-25T08:00:00" };
    vi.mocked(lookupWords).mockResolvedValueOnce([previous]);
    const onSaveFavorite = vi.fn();
    const user = userEvent.setup();
    renderWithDictionary(<TurnCorrectionCard scenarioId="cafe" text={correction.original} previousPartnerMessage="Hello."
      meta={{ source: "typed" }} onUseSuggestion={vi.fn()} onSaveFavorite={onSaveFavorite} />);
    await user.click(screen.getByRole("button", { name: "即时纠错" }));
    const attach = await screen.findByRole("button", { name: "在小结中收藏" });
    expect(onSaveFavorite).not.toHaveBeenCalled();
    await user.click(attach);
    expect(onSaveFavorite).toHaveBeenCalledOnce();
    await expect(onSaveFavorite.mock.calls[0][0]).resolves.toBe(correction.suggestion);
    expect(postWord).not.toHaveBeenCalled();
    expect(useWords.getState().words).toEqual([previous]);
  });
});
