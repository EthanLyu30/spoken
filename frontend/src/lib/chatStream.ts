import { reportTiming } from "./telemetry";

/** Both chat endpoints reject the same client errors. Retrying the plain
 * endpoint cannot fix these and may consume another rate-limit slot. */
export function chatRejectionMessage(error: unknown): string | null {
  const status = error && typeof error === "object" && "status" in error ? error.status : undefined;
  if (typeof status !== "number" || status < 400 || status >= 500) return null;
  if (status === 429) return "发送太频繁了，请稍后再试。";
  if (status === 401 || status === 403) return "无法继续对话，请重新登录后再试。";
  if (status === 400 || status === 413 || status === 422) return "这条消息未能发送，请修改内容后再试。";
  return "暂时无法发送，请刷新页面后再试。";
}

export async function readChatStream(
  response: Response,
  onText: (text: string) => void,
  timing?: {requestedAt: number; interactionId?: string},
): Promise<string> {
  if (!response.ok || !response.body) {
    throw Object.assign(new Error(`chat stream failed: ${response.status}`), { status: response.status });
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const events = response.headers.get("content-type")?.includes("text/event-stream");
  let full = "";
  let buffer = "";
  let completed = false;
  let lastTextAt: number | undefined;
  const deliver = () => {
    const now = performance.now();
    if (timing && lastTextAt === undefined) reportTiming("chat.first_text", now - timing.requestedAt, {interactionId: timing.interactionId});
    lastTextAt = now;
    onText(full);
  };
  const parse = (frame: string) => {
    const lines = frame.split(/\r?\n/);
    const event = lines.find((line) => line.startsWith("event:"))?.slice(6).trim();
    const data = lines.filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n");
    if (!data) return;
    if (event === "done") { completed = true; return; }
    const value = JSON.parse(data) as { text?: string; message?: string };
    if (event === "error") throw new Error(value.message || "回复中断，请重试。");
    if (event === "delta" && typeof value.text === "string") {
      full += value.text;
      deliver();
    }
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      const text = done ? decoder.decode() : decoder.decode(value, { stream: true });
      if (events) {
        buffer += text;
        let boundary: RegExpExecArray | null;
        while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
          parse(buffer.slice(0, boundary.index));
          buffer = buffer.slice(boundary.index + boundary[0].length);
          if (completed) break;
        }
      } else {
        full += text;
        if (text) deliver();
      }
      if (completed || done) break;
    }
    if (events && !completed) throw new Error("回复中断，请重试这一回合。");
    if (!full.trim()) throw new Error("empty stream");
  } finally {
    // Cancellation may wait for transport shutdown indefinitely. Initiate it,
    // observe rejection, and release our lock without delaying text or errors.
    try { void reader.cancel().catch(() => undefined); } catch { /* cleanup is best effort */ }
    try { reader.releaseLock(); } catch { /* preserve the original stream result */ }
  }
  if (timing) {
    const now = performance.now();
    reportTiming("chat.complete", now - timing.requestedAt, {interactionId: timing.interactionId});
    if (lastTextAt !== undefined) reportTiming("chat.tail", now - lastTextAt, {interactionId: timing.interactionId});
  }
  return full.trim();

}
