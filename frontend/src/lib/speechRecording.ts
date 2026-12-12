import { MAX_AUDIO_BYTES } from "./audioLimits";
import { startRecording, type ActiveRecorder } from "./recorder";
import { createLiveTranscription, isMoonshineTranscriptionReady, type LiveTranscription } from "./transcribe";

export interface SpeechRecording extends ActiveRecorder {
  mode: "local" | "cloud";
  live?: LiveTranscription;
}

/** Choose a single route before asking for permission. Open a cloud stream
 * only once capture is available, and forward every frame through stop(). */
export async function startSpeechRecording(
  signal: AbortSignal,
  onLimit?: () => void,
): Promise<SpeechRecording> {
  const mode = isMoonshineTranscriptionReady() ? "local" : "cloud";
  let bytes = 0;
  let live: LiveTranscription | undefined;
  const stream = () => {
    if (mode === "cloud") live ??= createLiveTranscription(signal);
    return live;
  };
  let recorder: ActiveRecorder | undefined;
  try {
    recorder = await startRecording(chunk => {
      if (signal.aborted) return;
      bytes += chunk.byteLength;
      if (onLimit && bytes > MAX_AUDIO_BYTES) {
        onLimit();
        return;
      }
      stream()?.send(chunk);
    }, signal);
    signal.throwIfAborted();
    return { mode, live: stream(), stop: recorder.stop };
  } catch (error) {
    live?.close();
    await recorder?.stop().catch(() => undefined);
    throw error;
  }
}
