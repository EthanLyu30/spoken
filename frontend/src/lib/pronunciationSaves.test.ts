import { afterEach, beforeEach, expect, it, vi } from "vitest";

let stop: (() => void) | undefined;
const prefix = "spoken-pronunciation-save-v1:";
const token = (version: string) => "header." + btoa(JSON.stringify({sub:"91", ver:version})) + ".signature";

beforeEach(() => {
  vi.resetModules();
  localStorage.clear();
});
afterEach(() => {
  stop?.();
  stop = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

it("keeps the same score and request ID through reload, reconnect and a concurrent manual retry", async () => {
  const { getAuthGeneration, setToken } = await import("./authToken");
  setToken(token("a"));
  const original = await import("./pronunciationSaves");
  const text = "I like coffee. ".repeat(20);
  const row = original.queueScore(text, 83, getAuthGeneration());
  const fetcher = vi.fn().mockRejectedValueOnce(new TypeError("lost response"));
  vi.stubGlobal("fetch", fetcher);
  await expect(original.sendScore(row)).rejects.toThrow("lost response");
  const first = fetcher.mock.calls[0][1];
  const name = Object.keys(localStorage).find(key => key.startsWith(prefix))!;
  expect(JSON.parse(localStorage.getItem(name)!)).toEqual({owner:row.owner, key:row.key, text, score:83});

  vi.resetModules();
  const restored = await import("./pronunciationSaves");
  let release!: (result: Response) => void;
  fetcher.mockReturnValueOnce(new Promise(r => { release = r; }));
  stop = restored.initializeScoreRecovery();
  window.dispatchEvent(new Event("online"));
  const retry = restored.retryScores();
  await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
  expect(fetcher.mock.calls[1][1].body).toBe(first.body);
  expect(fetcher.mock.calls[1][1].headers.Authorization).toBe("Bearer " + token("a"));
  release(Response.json({id: 12}));
  await retry;
  expect(restored.pendingScores()).toHaveLength(0);
  expect(localStorage.getItem(name)).toBeNull();
  await restored.retryScores();
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it("resumes on reconnection only for the originating account version and respects server deletion", async () => {
  const auth = await import("./authToken");
  const queue = await import("./pronunciationSaves");
  const fetcher = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(
    Response.json({detail:{code:"practice_record_deleted", message:"deleted"}}, {status:409}));
  vi.stubGlobal("fetch", fetcher);
  auth.setToken(token("original"));
  stop = queue.initializeScoreRecovery();
  const pending = queue.queueScore("My reference.", 73, auth.getAuthGeneration());
  await expect(queue.sendScore(pending)).rejects.toThrow("offline");
  auth.setToken(token("replacement"));
  window.dispatchEvent(new Event("online"));
  await queue.retryScores();
  await expect(queue.sendScore(pending)).rejects.toMatchObject({name:"AbortError"});
  expect(fetcher).toHaveBeenCalledOnce();
  auth.setToken(token("original"));
  await vi.waitFor(() => expect(queue.pendingScores()).toHaveLength(0));
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(fetcher.mock.calls[1][1].headers.Authorization).toBe("Bearer " + token("original"));
  window.dispatchEvent(new Event("online"));
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it("coalesces reconnects during a pending save into one more attempt if the first delivery fails late", async () => {
  const auth = await import("./authToken");
  const queue = await import("./pronunciationSaves");
  auth.setToken(token("late"));
  stop = queue.initializeScoreRecovery();
  let reject!: (error: Error) => void;
  const fetcher = vi.fn().mockReturnValueOnce(new Promise((_, fail) => { reject = fail; }))
    .mockResolvedValueOnce(Response.json({id:41}));
  vi.stubGlobal("fetch", fetcher);
  const row = queue.queueScore("Back online.", 87, auth.getAuthGeneration());
  const sent = queue.sendScore(row);
  window.dispatchEvent(new Event("online"));
  window.dispatchEvent(new Event("online"));
  reject(new TypeError("offline"));
  await expect(sent).rejects.toThrow("offline");
  await vi.waitFor(() => expect(queue.pendingScores()).toHaveLength(0));
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(fetcher.mock.calls[1][1].body).toBe(fetcher.mock.calls[0][1].body);
});

it("keeps retry available for this tab after a quota failure and reports the storage limit", async () => {
  const auth = await import("./authToken");
  const queue = await import("./pronunciationSaves");
  auth.setToken(token("limited"));
  const storage = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("full"); });
  const row = queue.queueScore("Hello.", 74, auth.getAuthGeneration());
  storage.mockRestore();
  expect(row.memoryOnly).toBe(true);
  expect(queue.pendingScores()[0].memoryOnly).toBe(true);
  const fetcher = vi.fn().mockResolvedValue(Response.json({id:77}));
  vi.stubGlobal("fetch", fetcher);
  await queue.retryScores();
  expect(fetcher).toHaveBeenCalledOnce();
  expect(queue.pendingScores()).toHaveLength(0);
});

it("does not submit malformed scores or another owner's queued data", async () => {
  const auth = await import("./authToken");
  const queue = await import("./pronunciationSaves");
  auth.setToken(token("original"));
  const row = queue.queueScore("Hello.", 78, auth.getAuthGeneration());
  const name = Object.keys(localStorage).find(key => key.startsWith(prefix))!;
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  for (const bad of [{score:999}, {text:""}, {owner:"guest:someone"}, {key:"other"}]) {
    localStorage.setItem(name, JSON.stringify({...row, ...bad}));
    await queue.retryScores();
  }
  expect(fetcher).not.toHaveBeenCalled();
});
