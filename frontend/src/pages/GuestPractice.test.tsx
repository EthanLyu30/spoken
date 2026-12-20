import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearToken, getAuthGeneration, setToken } from "../lib/authToken";
import { queueScore, sendScore } from "../lib/pronunciationSaves";
import { CLIENT_ID_KEY, getClientId } from "../lib/clientId";
import { initializeAuthSync } from "../lib/authSync";
import { conversationScope, readConversationDraft, saveConversationDraft } from "../lib/conversationDraft";
import { pendingWrites } from "../lib/ownerWrites";
import type { SaveSessionPayload } from "../lib/api";
import { useAuth } from "../store/auth";
import { useSession } from "../store/session";
import { pendingGuestRatingCount, retryGuestRatings, useWords } from "../store/words";
import { BrowserGuestHistory } from "../components/BrowserGuestHistory";
import Conversation from "./Conversation";
import Report from "./Report";

vi.mock("../lib/api", async load => ({
  ...await load<object>(),
  postChat: async () => ({ reply: "Hello" }),
  streamChat: async () => "Coming right up.",
}));
vi.mock("../lib/speech", () => ({ speakText: () => ({ done: Promise.resolve(), stop() {} }),
  prepareSpeech: () => ({ dispose() {}, consume() {} }) }));
vi.mock("../components/Buddy", () => ({ Buddy: () => null }));
vi.mock("../components/ChatBubble", () => ({ ChatBubble: ({ text }: { text: string }) => <div>{text}</div> }));

const accountToken = "header." + btoa(JSON.stringify({ sub: "83", ver: "account" })) + ".signature";
const submitted = new Map<string, SaveSessionPayload>();
const writes: { owner: string | null; body: SaveSessionPayload }[] = [];
const scores: { owner: string | null; key: string }[] = [];
const ratings: { guest: string | null; owner: string | null; key: string }[] = [];
const offPage = { id: 753, text: "boarding pass", created_at: "2026-12-19T08:23:00.000001",
  mastered: false, meaning: "登机牌", kind: "phrase", scenario_id: "airport", example: "" };
let finishFeedback: () => void;
let registrationCount: number;
let failWrite: boolean;
let registrationGate: Promise<void> | undefined;
let migration: boolean;
const register = () => useAuth.getState().register("guest@example.test", "test-password");

beforeEach(() => {
  cleanup();
  clearToken();
  localStorage.clear();
  sessionStorage.clear();
  getClientId();
  pendingWrites.clear();
  submitted.clear();
  writes.length = 0;
  scores.length = 0;
  ratings.length = 0;
  useWords.getState().reset();
  useSession.getState().clear();
  registrationCount = 0;
  failWrite = false;
  registrationGate = undefined;
  migration = true;
  Object.defineProperty(Element.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit = {}) => {
    const path = new URL(url, location.href).pathname;
    if (path === "/api/auth/guest-capabilities") return Response.json(registrationGate ? {protocol: 0} : { protocol: 1, ticket: "ticket" });
    if (path === "/api/auth/login") return Response.json({ token: accountToken, user: { id: 83 } });
    if (path === "/api/words/753/review") {
      const headers = new Headers(init.headers);
      const body = JSON.parse(String(init.body));
      ratings.push({ guest: headers.get("X-Client-Id"), owner: headers.get("Authorization"), key: body.client_request_id });
      if (failWrite) throw new TypeError("offline");
      if (body.activity === "learn_confirm") return Response.json(
        {detail: {code: "word_changed", message: "Already learned"}}, {status: 409});
      return Response.json({ ...offPage, familiarity: "uncertain" });
    }
    if (path === "/api/auth/register") {
      registrationCount++;
      await registrationGate;
      return Response.json({ token: accountToken, user: { id: 83 }, claim: { claimed: !registrationGate, migrated: migration } });
    }
    if (path === "/api/feedback") return new Promise<Response>(resolve => {
      finishFeedback = () => resolve(Response.json({ scenario_id: "cafe", overall: 84, summary: "Good work",
        scores: [], corrections: [], phrases: [], tip: "Try another one" }));
    });
    if (path === "/api/sessions" && init.method === "POST") {
      const body = JSON.parse(String(init.body)) as SaveSessionPayload;
      writes.push({ owner: new Headers(init.headers).get("Authorization"), body });
      if (failWrite) throw new TypeError("offline");
      submitted.set(body.client_session_id!, body);
      return Response.json({ ...body, id: 91, created_at: "2026-12-19T08:00:00.123456" }, { status: 201 });
    }
    if (path === "/api/sessions/91") return Response.json({ ...Array.from(submitted.values())[0], id: 91,
      created_at: "2026-12-19T08:00:00.123456" });
    if (path === "/api/practice" && init.method === "POST") {
      scores.push({ owner: new Headers(init.headers).get("Authorization"), key: JSON.parse(String(init.body)).client_request_id });
      if (failWrite) throw new TypeError("offline");
      return Response.json({id: 34});
    }
    if (path === "/api/words") return Response.json([]);
    if (path === "/api/sessions" || path === "/api/practice") return Response.json([]);
    if (path === "/api/scene-cues/cafe") return Response.json({ revision: 0, cues: null });
    return Response.json({});
  }));
});

afterEach(() => {
  cleanup();
  clearToken();
  pendingWrites.clear();
  vi.unstubAllGlobals();
});

async function completeGuestTurn(exit: "返回" | "看小结", beforeExit?: () => void) {
  const page = render(<MemoryRouter initialEntries={["/practice/cafe"]}>
    <Routes>
      <Route path="/practice/:scenarioId" element={<Conversation />} />
      <Route path="/scenes" element={<p>Scenes</p>} />
      <Route path="/report/:sessionId" element={<Report />} />
    </Routes>
  </MemoryRouter>);
  await screen.findByText("Hello");
  fireEvent.click(screen.getByRole("button", { name: "文字练习" }));
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Tea please." } });
  fireEvent.click(screen.getByRole("button", { name: "发送" }));
  await screen.findByText("Coming right up.");
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Private draft" } });
  beforeExit?.();
  fireEvent.click(screen.getByRole(exit === "返回" ? "link" : "button", { name: exit }));
  return page;
}

it.each(["返回", "看小结"] as const)("stops the %s handoff when the guest changed before its storage event", async exit => {
  const stop = initializeAuthSync();
  try {
    await completeGuestTurn(exit, () => localStorage.setItem(CLIENT_ID_KEY, "different-device"));
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).endsWith("/feedback"))).toBe(false);
    expect(writes).toHaveLength(0);
    expect(useSession.getState().messages).toEqual([]);
    expect(readConversationDraft(conversationScope("cafe", null))).toBeNull();
  } finally { stop(); }
});

it("can register after the transcript was saved even if its later score failed", async () => {
  await completeGuestTurn("返回");
  await waitFor(() => expect(submitted.size).toBe(1));
  failWrite = true;
  await act(async () => finishFeedback());
  expect(writes.map(row => row.body.overall)).toEqual([null,84]);
  failWrite = false;
  await register();
  expect(registrationCount).toBe(1);
  expect(submitted.size).toBe(1);
});

it.each(["返回", "看小结"] as const)("keeps the turn through %s, registration during grading and a later score", async exit => {
  const before = conversationScope("cafe", null);
  const page = await completeGuestTurn(exit);
  expect(writes).toHaveLength(1);
  expect(writes[0]).toMatchObject({ owner: null, body: { overall: null, scores: [], client_session_id: expect.any(String) } });
  expect(JSON.stringify(writes[0])).toContain("Tea please.");
  expect(JSON.stringify(writes[0])).not.toContain("Private draft");
  await act(register);
  expect(registrationCount).toBe(1);
  await act(async () => finishFeedback());
  expect(writes).toHaveLength(1);
  expect(readConversationDraft(before)?.submitted).toBeUndefined();
  page.unmount();
  useSession.getState().clear();
  render(<MemoryRouter initialEntries={["/report/saved/91"]}>
    <Routes><Route path="/report/saved/:savedSessionId" element={<Report />} /></Routes>
  </MemoryRouter>);
  await waitFor(() => expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith("/feedback"))).toHaveLength(2));
  await act(async () => finishFeedback());
  expect(writes).toHaveLength(2);
  expect(writes[1]).toMatchObject({ owner: "Bearer " + accountToken, body: {
    client_session_id: writes[0].body.client_session_id, overall: 84, messages: writes[0].body.messages,
  } });
  expect(submitted.size).toBe(1);
});

it("recovers only completed guest drafts before registration after a reload", async () => {
  const scope = conversationScope("cafe", null);
  const draft = { input: "Private draft", inputMode: "text" as const, messages: [{ role: "user" as const, content: "Tea." }],
    marked: [{turn_index: 0, original: "Tea.", suggestion: "Tea, please.", note: "", self_marked: true, marked: true}] };
  saveConversationDraft(scope, { ...draft, practiceId: "paused" });
  saveConversationDraft(scope, { ...draft, practiceId: "sent", submitted: "background" });
  await register();
  expect(writes).toHaveLength(1);
  expect(writes[0]).toMatchObject({owner:null, body:{client_session_id:"sent", overall:null, corrections:draft.marked}});
  expect(JSON.stringify(writes)).not.toContain("Private draft");
  expect(readConversationDraft(scope, "paused")).toMatchObject(draft);
  expect(readConversationDraft(scope, "sent")).toBeNull();
});

it.each([true, false])("holds feedback in the legacy registration response gap until migration is confirmed (%s)", async migrated => {
  await completeGuestTurn("返回");
  migration = migrated;
  let release!: () => void;
  registrationGate = new Promise<void>(resolve => { release = resolve; });
  const registration = register();
  try {
    await waitFor(() => expect(registrationCount).toBe(1));
    await act(async () => finishFeedback());
    expect(writes).toHaveLength(1);
    expect(writes[0].body.overall).toBeNull();
  } finally {
    await act(async () => { release(); await registration; });
  }
  if (migrated) {
    await waitFor(() => expect(writes).toHaveLength(2));
    expect(writes[1]).toMatchObject({owner: "Bearer " + accountToken, body: {
      client_session_id: writes[0].body.client_session_id, overall: 84,
    }});
  } else expect(writes).toHaveLength(1);
});

it("never forwards a guest's late score to an unrelated account", async () => {
  await completeGuestTurn("返回");
  act(() => setToken(accountToken));
  await act(async () => finishFeedback());
  expect(writes).toHaveLength(1);
  expect(writes[0]).toMatchObject({owner:null, body:{overall:null}});
});

it("flushes an offline follow-reading result before registration under its original guest receipt", async () => {
  const score = queueScore("Coffee please.", 89, getAuthGeneration());
  failWrite = true;
  await expect(sendScore(score)).rejects.toThrow("offline");
  failWrite = false;
  await register();
  expect(registrationCount).toBe(1);
  expect(scores).toEqual([{owner:null,key:score.key},{owner:null,key:score.key}]);
});

async function missGuestRating() {
  useWords.setState({ words: [offPage] });
  failWrite = true;
  await expect(useWords.getState().review(offPage, "uncertain", "prior-rating", "due", "second")).rejects.toThrow("offline");
  useWords.getState().reset();
  pendingWrites.clear(); // reloaded outside WordBag
}

it("confirms a guest rating before migration even when its word was never paged in after reload", async () => {
  const guest = getClientId();
  await missGuestRating();
  await expect(register()).rejects.toThrow("offline");
  expect(registrationCount).toBe(0);
  expect(Object.keys(localStorage).some(k => k.startsWith("spoken-word-rating:"))).toBe(true);
  failWrite = false;
  await register();
  expect(registrationCount).toBe(1);
  expect(ratings).toEqual(Array(3).fill({ guest, owner: null, key: "prior-rating" }));
  expect(Object.keys(localStorage).some(k => k.startsWith("spoken-word-rating:"))).toBe(false);
});

it("can recover ratings and scores after existing-account login without writing to that account", async () => {
  const guest = getClientId();
  await missGuestRating();
  const score = queueScore("Coffee please.", 89, getAuthGeneration());
  await expect(sendScore(score)).rejects.toThrow("offline");
  await useAuth.getState().login("guest@example.test", "test-password");
  expect(ratings.every(row => !row.owner)).toBe(true);
  expect(scores.every(row => !row.owner)).toBe(true);
  useAuth.getState().logout();
  expect(getClientId()).not.toBe(guest);
  await useAuth.getState().login("guest@example.test", "test-password");
  render(<BrowserGuestHistory />);
  fireEvent.click(screen.getByRole("button", { name: "查看本浏览器的游客记录" }));
  fireEvent.change(screen.getByLabelText("游客记录来源"), { target: { value: "1" } });
  const retry = await screen.findByRole("button", { name: /补存游客记录/ });
  failWrite = false;
  fireEvent.click(retry);
  await waitFor(() => expect(screen.queryByRole("button", { name: /补存游客记录/ })).toBeNull());
  expect(scores.at(-1)).toEqual({key:score.key, owner:null});
  expect(ratings.at(-1)).toEqual({guest, key:"prior-rating", owner:null});
  expect(scores.length).toBeGreaterThan(1);
  expect(ratings.length).toBeGreaterThan(1);
  expect(Object.keys(localStorage).some(k => /^spoken-(word-rating|pronunciation-save-v1):/.test(k))).toBe(false);
  for (const [url, init] of vi.mocked(fetch).mock.calls) {
    if (!String(url).endsWith("/review") && !String(url).endsWith("/practice")) continue;
    if (init?.method !== "POST" || init.credentials !== "omit") continue;
    const headers = new Headers(init.headers);
    expect(headers.get("X-Client-Id")).toBe(guest);
    expect(headers.has("Authorization")).toBe(false);
    expect(headers.get("X-Claim-Protocol")).toBe("1");
  }
});

it("retiring an obsolete learning attempt never drops a later valid review before registration", async () => {
  useWords.setState({ words: [offPage] });
  failWrite = true;
  await expect(useWords.getState().review(offPage, true, "obsolete", "learn_confirm", "first")).rejects.toThrow();
  await expect(useWords.getState().review(offPage, true, "still-valid", "due", "first")).rejects.toThrow();
  useWords.getState().reset();
  pendingWrites.clear();
  ratings.length = 0;
  failWrite = false;
  await register();
  expect(ratings.map(r => r.key)).toEqual(["obsolete", "still-valid"]);
  expect(registrationCount).toBe(1);
});

it("clears the active guest's earlier failed request after manual recovery", async () => {
  const score = queueScore("Coffee please.", 89, getAuthGeneration());
  failWrite = true;
  await expect(sendScore(score)).rejects.toThrow("offline");
  render(<BrowserGuestHistory />);
  fireEvent.click(screen.getByRole("button", { name: "查看本浏览器的游客记录" }));
  failWrite = false;
  fireEvent.click(await screen.findByRole("button", { name: /补存游客记录/ }));
  await waitFor(() => expect(screen.queryByRole("button", { name: /补存游客记录/ })).toBeNull());
  expect(pendingWrites.size).toBe(0);
  await register();
  expect(registrationCount).toBe(1);
});

it("ignores late word-changed replies after leaving an archived guest's history", async () => {
  const guestId = getClientId();
  await missGuestRating();
  setToken(accountToken);
  const controller = new AbortController();
  let release!: (response: Response) => void;
  vi.mocked(fetch).mockReturnValueOnce(new Promise<Response>(resolve => { release = resolve; }));
  const saving = retryGuestRatings({ guestId, generation: getAuthGeneration(), signal: controller.signal });
  controller.abort();
  release(Response.json({ detail: { code: "word_changed", message: "outdated" } }, { status: 409 }));
  await expect(saving).rejects.toMatchObject({ name: "AbortError" });
  expect(pendingGuestRatingCount(guestId)).toBe(1);
});
