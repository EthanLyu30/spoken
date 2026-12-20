import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { postDictionaryLookup } from "../../lib/api";
import { clearDictionarySessionCache } from "../../lib/dictionary";
import { useWords } from "../../store/words";
import { DictionaryProvider } from "./DictionaryProvider";
import { DictionarySceneContext } from "./DictionaryContext";
import { InteractiveEnglishText } from "./InteractiveEnglishText";

const { collectWord, lookupWords } = vi.hoisted(() => ({
  collectWord: vi.fn(),
  lookupWords: vi.fn(),
}));

vi.mock("../../lib/api", () => ({
  postDictionaryLookup: vi.fn(),
  postWord: collectWord,
  lookupWords,
}));

vi.mock("../../lib/speech", () => ({
  speakText: vi.fn(() => ({
    done: Promise.resolve(),
    stop: vi.fn(),
  })),
}));

const worldEntry = {
  query: "world",
  phonetic: "/wɜːrld/",
  part_of_speech: "noun",
  meaning: "世界",
  example: "The world is changing.",
  example_zh: "世界正在变化。",
};

describe("InteractiveEnglishText", () => {
  beforeEach(() => {
    clearDictionarySessionCache();
    useWords.getState().reset();
    lookupWords.mockReset().mockResolvedValue([]);
    collectWord.mockReset().mockImplementation(async word => ({
      id: 11, mastered: false, created_at: "2026-12-10", scenario_id: "", ...word,
    }));
    vi.mocked(postDictionaryLookup).mockReset();
    vi.mocked(postDictionaryLookup).mockResolvedValue(worldEntry);
  });

  it("recognizes a differently cased saved word outside the current page", async () => {
    lookupWords.mockResolvedValueOnce([{ id: 73, text: "WORLD", meaning: "世界", example: "", kind: "word",
      scenario_id: "cafe", mastered: false, created_at: "2026-11-01" }]);
    render(<DictionaryProvider><InteractiveEnglishText text="world" /></DictionaryProvider>);
    await userEvent.click(screen.getByRole("button", { name: "查询 world" }));
    expect(await screen.findByRole("button", { name: "已收藏" })).toBeDisabled();
    expect(lookupWords).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ texts: ["world"], insensitive: true }), expect.any(AbortSignal),
    );
    expect(collectWord).not.toHaveBeenCalled();
  });

  it("keeps the definition available but does not add a word until its saved status is known", async () => {
    lookupWords.mockRejectedValueOnce(new Error("offline"));
    render(<DictionaryProvider><InteractiveEnglishText text="world" /></DictionaryProvider>);
    await userEvent.click(screen.getByRole("button", { name: "查询 world" }));
    expect(await screen.findByText("世界")).toBeVisible();
    const retry = await screen.findByRole("button", { name: "重试读取收藏" });
    expect(screen.queryByRole("button", { name: "加入生词本" })).toBeNull();
    await userEvent.click(retry);
    expect(await screen.findByRole("button", { name: "加入生词本" })).toBeEnabled();
    expect(collectWord).not.toHaveBeenCalled();
    expect(postDictionaryLookup).toHaveBeenCalledOnce();
  });

  it("keeps punctuation visible and opens a word lookup", async () => {
    const user = userEvent.setup();
    const { container } = render(
      <DictionaryProvider>
        <InteractiveEnglishText text="Hello, world!" />
      </DictionaryProvider>,
    );

    expect(container).toHaveTextContent("Hello, world!");
    await user.click(screen.getByRole("button", { name: "查询 world" }));

    expect(await screen.findByText("世界")).toBeInTheDocument();
    expect(postDictionaryLookup).toHaveBeenCalledWith("world");
  });

  it("does not fire a word click while a phrase selection exists", async () => {
    const user = userEvent.setup();
    const getSelection = vi.spyOn(window, "getSelection").mockReturnValue({
      isCollapsed: false,
      toString: () => "Hello world",
    } as unknown as Selection);
    render(
      <DictionaryProvider>
        <InteractiveEnglishText text="Hello world" />
      </DictionaryProvider>,
    );

    await user.click(screen.getByRole("button", { name: "查询 Hello" }));

    expect(postDictionaryLookup).not.toHaveBeenCalled();
    getSelection.mockRestore();
  });

  it("keeps the original scene when a selected phrase is added from the dictionary", async () => {
    vi.mocked(postDictionaryLookup).mockResolvedValue({
      ...worldEntry,
      query: "run into",
      phonetic: "",
      part_of_speech: "phrasal verb",
      meaning: "偶然遇见",
      example: "I ran into an old friend.",
      example_zh: "我偶遇了一位老朋友。",
    });
    const { container } = render(
      <DictionaryProvider>
        <DictionarySceneContext.Provider value={{ scenario_id: "networking" }}>
          <InteractiveEnglishText text="I may run into an old friend." />
        </DictionarySceneContext.Provider>
      </DictionaryProvider>,
    );
    const root = container.querySelector("[data-dictionary-text]");
    expect(root).not.toBeNull();
    const getSelection = vi.spyOn(window, "getSelection").mockReturnValue({
      isCollapsed: false,
      rangeCount: 1,
      anchorNode: root,
      focusNode: root,
      toString: () => "run into",
      getRangeAt: () =>
        ({
          getBoundingClientRect: () => new DOMRect(20, 30, 80, 20),
        }) as Range,
    } as unknown as Selection);

    fireEvent.mouseUp(document);

    expect(await screen.findByText("偶然遇见")).toBeInTheDocument();
    expect(postDictionaryLookup).toHaveBeenCalledWith("run into");
    getSelection.mockRestore();
    await userEvent.click(screen.getByRole("button", { name: "加入生词本" }));
    expect(collectWord).toHaveBeenCalledWith(expect.objectContaining({ scenario_id: "networking", text: "run into", kind: "phrase" }));
  });

  it("adds a loaded word to the word bag", async () => {
    const user = userEvent.setup();
    render(
      <DictionaryProvider>
        <InteractiveEnglishText text="world" />
      </DictionaryProvider>,
    );

    await user.click(screen.getByRole("button", { name: "查询 world" }));
    await user.click(
      await screen.findByRole("button", { name: "加入生词本" }),
    );

    expect(collectWord).toHaveBeenCalledWith({
      text: "world",
      meaning: "世界",
      example: "The world is changing.",
      kind: "word",
    });
  });

  it("uses one Tab stop per passage and arrow keys to select a lookup word", async () => {
    const user = userEvent.setup();
    render(<DictionaryProvider><InteractiveEnglishText text="Hello world again" /><button>Next action</button></DictionaryProvider>);
    await user.tab();
    expect(screen.getByRole("button", { name: "查询 Hello" })).toHaveFocus();
    await user.keyboard("{ArrowRight}");
    expect(screen.getByRole("button", { name: "查询 world" })).toHaveFocus();
    await user.tab();
    expect(screen.getByRole("button", { name: "Next action" })).toHaveFocus();
  });
});
