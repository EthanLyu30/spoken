import { afterEach, expect, it, vi } from "vitest";
import { checkWordTranslation, deleteWord, getWordRetest, getWords, patchWord, patchWordTopic, readGuestHistory,
  savePractice, reviewWord, postSession, rateWordRetest, startWordRetest } from "./api";
afterEach(() => vi.unstubAllGlobals());

it("opts vocabulary reads and writes into the learning-aware response", async () => {
  const fetcher = vi.fn(async (_url: string, _init: RequestInit) => new Response("[]"));
  vi.stubGlobal("fetch", fetcher);

  await getWords();
  await reviewWord(1, false);
  await readGuestHistory("guest", new AbortController().signal);

  expect(fetcher.mock.calls.map(([url, init]) => [url.includes("/api/words"), new Headers(init.headers).get("X-Word-Learning")]))
    .toEqual([[true, "1"], [true, "1"], [false, null], [false, null], [true, "1"]]);
});
it("uses keepalive only for an explicitly exiting session within the UTF-8 byte budget", async () => {
  const calls: RequestInit[] = [];
  vi.stubGlobal("fetch", async (_url:string, init:RequestInit) => { calls.push(init); return new Response("{}"); });
  const payload={scenario_id:"interview", messages:[{role:"user" as const,content:"I coordinated the rollout."}],
    overall:null,summary:"",tip:"",scores:[],client_session_id:"receipt-exit"};
  await postSession(payload);
  await postSession(payload,undefined,true);
  await postSession({...payload,messages:Array.from({length:30},()=>({role:"user" as const,content:"讲".repeat(1000)}))},undefined,true);
  expect(calls.map(call=>Boolean(call.keepalive))).toEqual([false,true,false]);
  expect(calls.map(call=>JSON.parse(String(call.body)).client_session_id)).toEqual(["receipt-exit","receipt-exit","receipt-exit"]);
});
it("sends optional practice and review receipts without changing legacy signal positions", async () => {
  const requests: {
    body: Record<string, unknown>;
    signal: AbortSignal;
  }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
    requests.push({ body: JSON.parse(init.body as string), signal: init.signal as AbortSignal });
    return new Response("{}");
  }));
  const controller = new AbortController();
  await savePractice("interview", 4, "title", "detail", controller.signal, "practice-once");
  await reviewWord(1, true, controller.signal, "review-once");
  await savePractice("pronunciation", 90);
  await reviewWord(1, false);
  expect(requests.map(request => request.body)).toEqual([
    { kind: "interview", score: 4, title: "title", detail: "detail", client_request_id: "practice-once" },
    { remembered: true, client_request_id: "review-once" },
    { kind: "pronunciation", score: 90, title: "", detail: "" },
    { remembered: false },
  ]);
  controller.abort();
  expect(requests[0].signal.aborted).toBe(true);
  expect(requests[1].signal.aborted).toBe(true);
});

it("sends the original word timestamp with its full precision and rating receipt", async () => {
  const fetcher = vi.fn(async (_url: string, _init: RequestInit) => new Response("{}"));
  vi.stubGlobal("fetch", fetcher);
  const createdAt = "2026-11-25T11:45:10.123456";
  await reviewWord(1, "uncertain", undefined, "word-rating", createdAt);
  expect(JSON.parse(String(fetcher.mock.calls[0][1].body))).toEqual({
    remembered: false, uncertain: true, client_request_id: "word-rating", created_at: createdAt,
  });
});

it("binds edits, grading and deletion to the displayed word and prompt", async () => {
  const fetcher = vi.fn(async (_url: string, _init: RequestInit) => new Response("{}"));
  vi.stubGlobal("fetch", fetcher);
  const word = { id: 42, created_at: "2026-11-25T11:45:10.123456+08:00" };
  await patchWord(word, true);
  await patchWordTopic(word, null);
  await checkWordTranslation(word.id, "brand new", new AbortController().signal, word.created_at, "全新的");
  await deleteWord(word);
  expect(fetcher.mock.calls.slice(0, 3).map(([, init]) => JSON.parse(String(init.body)))).toEqual([
    { mastered: true, created_at: word.created_at },
    { topic: null, created_at: word.created_at },
    { answer: "brand new", created_at: word.created_at, expected_prompt: "全新的" },
  ]);
  const [url, init] = fetcher.mock.calls[3];
  expect(init.method).toBe("DELETE");
  expect(url).toMatch(/\/api\/words\/42\?created_at=/);
  expect(new URL(url, "https://app.test").searchParams.get("created_at")).toBe(word.created_at);
});

it("sends at most 1200 Unicode characters of a long legacy review prompt", async () => {
  const fetcher = vi.fn(async (_url: string, _init: RequestInit) => new Response("{}"));
  vi.stubGlobal("fetch", fetcher);
  const prompt = "答".repeat(1199) + "🗓";
  await checkWordTranslation(1, "reply", new AbortController().signal, "2026-12-01", "  " + prompt + "。 ");
  expect(JSON.parse(String(fetcher.mock.calls[0][1].body)).expected_prompt).toBe(prompt);
});

it("sends the activity only for an explicitly scoped word review", async () => {
  const fetcher = vi.fn(async (_url: string, _init: RequestInit) => new Response("{}"));
  vi.stubGlobal("fetch", fetcher);

  await reviewWord(1, true, undefined, "learn-once", undefined, "learn");
  await reviewWord(1, false, undefined, "due-once", undefined, "due");
  await reviewWord(1, "uncertain", undefined, "early-once", undefined, "early");
  await reviewWord(1, true);
  expect(fetcher.mock.calls.map(([, init]) => JSON.parse(String(init.body)))).toEqual([
    { remembered: true, client_request_id: "learn-once", activity: "learn" },
    { remembered: false, client_request_id: "due-once", activity: "due" },
    { remembered: false, uncertain: true, client_request_id: "early-once", activity: "early" },
    { remembered: true },
  ]);
});

it("keeps actual recall separate from the chosen rating and the retest learning snapshot", async () => {
  const fetcher = vi.fn(async (_url: string, _init: RequestInit) => new Response("{}"));
  vi.stubGlobal("fetch", fetcher);
  await reviewWord(1, true, undefined, "rating", "2026-12-01", "early", "guided");
  await rateWordRetest("round", 0, "uncertain", { learning: true, last_reviewed: null, recall: "first" });
  expect(fetcher.mock.calls.map(([, init]) => JSON.parse(String(init.body)))).toEqual([
    { remembered: true, client_request_id: "rating", created_at: "2026-12-01", activity: "early", recall: "guided" },
    { rating: "uncertain", spaced: true, learning_snapshot: { learning: true, last_reviewed: null }, recall: "first" },
  ]);
});

it("sends assessment snapshots and preserves legacy retest payloads", async () => {
  const fetcher = vi.fn(async (_url: string, _init: RequestInit) => new Response("{}"));
  vi.stubGlobal("fetch", fetcher);

  await rateWordRetest("round", 0, "familiar", { learning: true, last_reviewed: null });
  await rateWordRetest("round", 1, "uncertain", { learning: false, last_reviewed: "2026-11-25T10:00:00.000001" });
  await rateWordRetest("round", 2, "forgot");
  await rateWordRetest("round", 3, "unavailable");
  await rateWordRetest("round", 2, "reinforced");

  expect(fetcher.mock.calls.map(([, init]) => JSON.parse(String(init.body)))).toEqual([
    { rating: "familiar", spaced: true, learning_snapshot: { learning: true, last_reviewed: null } },
    { rating: "uncertain", spaced: true,
      learning_snapshot: { learning: false, last_reviewed: "2026-11-25T10:00:00.000001" } },
    { rating: "forgot", followup: true, spaced: true },
    { rating: "unavailable", spaced: true },
    { rating: "reinforced", spaced: true },
  ]);
});


it("opts into reinforcement when reading or starting a retest", async () => {
  const fetcher = vi.fn(async (_url: string, _init: RequestInit) => new Response("{}"));
  vi.stubGlobal("fetch", fetcher);

  await getWordRetest();
  await startWordRetest(true, "finished-round");

  const [[readUrl, readInit], [startUrl, startInit]] = fetcher.mock.calls;
  expect(readUrl).toMatch(/\/api\/words\/retest\?spaced=true$/);
  expect(readInit.cache).toBe("no-store");
  expect(startUrl).toMatch(/\/api\/words\/retest$/);
  expect(startInit.method).toBe("POST");
  expect(JSON.parse(String(startInit.body))).toEqual({ include_scene: true, replace_id: "finished-round", spaced: true });
});
