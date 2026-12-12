/** Canonical whole-buffer conversion, also retained by recorder's legacy exports. */
export function resampleTo16k(input: Float32Array, inRate: number): Float32Array {
  if (inRate === 16000 || input.length === 0)
    return input;
  const ratio = inRate / 16000;
  const out = new Float32Array(Math.round(input.length / ratio));
  for (let i = 0;i < out.length;i++) {
    const idx = i * ratio;
    const i0 = Math.floor(idx), i1 = Math.min(i0 + 1, input.length - 1);
    const frac = idx - i0;
    out[i] = input[i0] * (1 - frac) + input[i1] * frac;
  }
  return out;
}
export function floatToPcm16(input: Float32Array): ArrayBuffer {
  const buf = new ArrayBuffer(input.length * 2), view = new DataView(buf);
  for (let i = 0;i < input.length;i++) {
    const s = Math.max(-1, Math.min(1, input[i]));
    view.setInt16(i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return buf;
}
const FRAME = 320; // 20 ms at 16 kHz
const MIN_VARIANCE = (32768 * 0.008) ** 2;
function variance(samples: Int16Array, start: number, count: number) {
  let sum = 0, squares = 0;
  for (let i = start; i < start + count; i++) {
    sum += samples[i];
    squares += samples[i] ** 2;
  }
  return squares / count - (sum / count) ** 2;
}

/** Retry only sustained sound. Ignore microphone DC offset and isolated clicks. */
export function hasSustainedAudio(pcm: ArrayBuffer): boolean {
  const samples = new Int16Array(pcm, 0, Math.floor(pcm.byteLength / 2));
  let activeFrames = 0;
  for (let start = 0; start + FRAME <= samples.length; start += FRAME) {
    activeFrames = variance(samples, start, FRAME) >= MIN_VARIANCE ? activeFrames + 1 : 0;
    if (activeFrames >= 4) return true;
  }
  return false;
}

/** Only for an empty transcription. No per-frame series or audio is retained. */
export function summarizeAsrInput(pcm: ArrayBuffer) {
  const samples = new Int16Array(pcm, 0, Math.floor(pcm.byteLength / 2));
  const n = samples.length;
  let active = 0, longest = 0, run = 0, first = n, last = 0;
  let peak = 0, clipped = 0, energy = 0;
  for (let i = 0; i < n; i++) {
    peak = Math.max(peak, Math.abs(samples[i]));
    if (samples[i] === 32767 || samples[i] === -32768) clipped++;
  }
  for (let start = 0; start < n; start += FRAME) {
    const count = Math.min(n - start, FRAME);
    const level = variance(samples, start, count);
    energy += level * count;
    if (level >= MIN_VARIANCE && count === FRAME) {
      first = Math.min(first, start);
      last = start + count;
      active += count;
      run += count;
      longest = Math.max(longest, run);
    } else run = 0;
  }
  const db = (value: number) => Math.max(-100, Math.round(20 * Math.log10(value / 32768)));
  return {
    clip_ms: Math.floor(n / 16), active_ms: active / 16, longest_active_ms: longest / 16,
    leading_quiet_ms: Math.floor(first / 16), trailing_quiet_ms: Math.floor((n - last) / 16),
    peak_dbfs: db(peak), rms_dbfs: db(Math.sqrt(energy / (n || 1))),
    clipped_permille: Math.round(1000 * clipped / (n || 1)),
  };
}

/** Absolute output indices avoid per-block rounding and accumulated float drift. */
export class IncrementalPcm16 {
  private readonly ratio: number;
  private samples = new Float32Array(0);
  private base = 0;
  private received = 0;
  private output = 0;
  private finished = false;
  constructor(rate: number) {
    if (!Number.isFinite(rate) || rate <= 0)
      throw new Error("Unsupported capture sample rate");
    this.ratio = rate / 16000;
  }
  push(samples: Float32Array): ArrayBuffer {
    if (this.finished)
      return new ArrayBuffer(0);
    const next = new Float32Array(this.samples.length + samples.length);
    next.set(this.samples);
    next.set(samples, this.samples.length);
    this.samples = next;
    this.received += samples.length;
    return this.convert(false);
  }
  flush(): ArrayBuffer {
    if (this.finished)
      return new ArrayBuffer(0);
    this.finished = true;
    return this.convert(true);
  }
  private convert(final: boolean): ArrayBuffer {
    const limit = Math.round(this.received / this.ratio);
    const output: number[] = [];
    while (this.output < limit) {
      const index = this.output * this.ratio, lower = Math.floor(index), fraction = index - lower;
      // Interpolation needs the next sample unless this position is exact.
      if (!final && fraction !== 0 && lower + 1 >= this.received)
        break;
      const upper = Math.min(lower + 1, this.received - 1);
      output.push(this.samples[lower - this.base] * (1 - fraction) + this.samples[upper - this.base] * fraction);
      this.output++;
    }
    const keepFrom = Math.max(this.base, Math.min(Math.floor(this.output * this.ratio), this.received - 1));
    this.samples = this.samples.slice(keepFrom - this.base);
    this.base = keepFrom;
    // Match whole-buffer Float32 rounding before conversion to signed PCM16.
    return floatToPcm16(new Float32Array(output));
  }
}
