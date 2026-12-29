const RATE = 16_000;
const PRE_ROLL_MS = 300;
const END_SILENCE_MS = 800;
const MIN_SPEECH_MS = 350;
const MAX_CLIP_MS = 25_000;

export interface SpeechClip {
  samples: Float32Array;
  /** How long before the call to `push` that returned it the clip started and ended. */
  startedAgoMs: number;
  endedAgoMs: number;
}

const ms = (samples: number) => (samples / RATE) * 1000;

/** Cuts a microphone signal into spoken clips at pauses. */
export class SpeechDetector {
  private chunks: Float32Array[] = [];
  private length = 0;
  private voiced = 0;
  private silence = 0;
  private speaking = false;
  private floor = 0.004;
  private carry = 0;

  constructor(private readonly inputRate: number) {}

  /** Whether someone is in the middle of a sentence. */
  get hearing(): boolean {
    return this.speaking;
  }

  push(input: Float32Array): SpeechClip | null {
    const chunk = this.downsample(input);
    if (chunk.length === 0) return null;
    let energy = 0;
    for (const sample of chunk) energy += sample * sample;
    const rms = Math.sqrt(energy / chunk.length);
    const loud = rms > Math.max(0.008, this.floor * 3);
    if (!loud) this.floor = this.floor * 0.95 + rms * 0.05;

    this.chunks.push(chunk);
    this.length += chunk.length;
    if (loud) {
      this.speaking = true;
      this.voiced += chunk.length;
      this.silence = 0;
    } else {
      this.silence += chunk.length;
    }

    if (!this.speaking) {
      this.trim();
      return null;
    }
    if (ms(this.silence) >= END_SILENCE_MS || ms(this.length) >= MAX_CLIP_MS) return this.flush();
    return null;
  }

  /** Ends the current clip, for example when the recording pauses or stops. */
  flush(): SpeechClip | null {
    const spoken = this.speaking && ms(this.voiced) >= MIN_SPEECH_MS;
    const samples = new Float32Array(this.length);
    let offset = 0;
    for (const chunk of this.chunks) {
      samples.set(chunk, offset);
      offset += chunk.length;
    }
    const clip = { samples, startedAgoMs: ms(this.length), endedAgoMs: ms(this.silence) };
    this.chunks = [];
    this.length = this.voiced = this.silence = 0;
    this.speaking = false;
    return spoken ? clip : null;
  }

  private trim() {
    while (
      this.chunks.length > 1 &&
      ms(this.length - (this.chunks[0]?.length ?? 0)) > PRE_ROLL_MS
    ) {
      this.length -= this.chunks.shift()?.length ?? 0;
    }
  }

  private downsample(input: Float32Array): Float32Array {
    const step = this.inputRate / RATE;
    const output: number[] = [];
    let position = this.carry;
    for (; position + step <= input.length; position += step) {
      let sum = 0;
      const from = Math.floor(position);
      const to = Math.max(from + 1, Math.floor(position + step));
      for (let i = from; i < to; i++) sum += input[i] ?? 0;
      output.push(sum / (to - from));
    }
    this.carry = Math.max(0, position - input.length);
    return Float32Array.from(output);
  }
}

/** 16-bit mono WAV, the format DeepSeek's speech to text expects. */
export function toWav(samples: Float32Array): Blob {
  const view = new DataView(new ArrayBuffer(44 + samples.length * 2));
  const write = (offset: number, value: string) =>
    [...value].forEach((char, i) => view.setUint8(offset + i, char.charCodeAt(0)));
  write(0, "RIFF");
  view.setUint32(4, 36 + samples.length * 2, true);
  write(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, RATE, true);
  view.setUint32(28, RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  write(36, "data");
  view.setUint32(40, samples.length * 2, true);
  samples.forEach((sample, i) => {
    view.setInt16(44 + i * 2, Math.max(-1, Math.min(1, sample)) * 0x7fff, true);
  });
  return new Blob([view.buffer], { type: "audio/wav" });
}
