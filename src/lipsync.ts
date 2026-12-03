// Microphone -> VRM viseme weights (aa, ih, ou, ee, oh).
//
// Loudness opens the mouth; a rough formant (F1/F2) estimate from the
// spectrum picks which vowel shape to use.

import type { LipSyncSettings } from './settings';

export const VISEMES = ['aa', 'ih', 'ou', 'ee', 'oh'] as const;
export type Viseme = (typeof VISEMES)[number];

// Approximate formant centres (Hz) for each vowel.
const VOWELS: Record<Viseme, [number, number]> = {
  aa: [780, 1250],
  ih: [320, 2300],
  ou: [360, 1350],
  ee: [500, 1900],
  oh: [520, 900],
};

export class LipSync {
  weights: Record<Viseme, number> = { aa: 0, ih: 0, ou: 0, ee: 0, oh: 0 };
  volume = 0; // 0..1 mouth openness after gating
  levelDb = -100; // raw input level for the meter
  running = false;

  private ctx: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private stream: MediaStream | null = null;
  private time = new Float32Array(2048);
  private freq = new Float32Array(1024);

  constructor(private settings: () => LipSyncSettings) {}

  async start(deviceId: string) {
    this.stop();
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        deviceId: deviceId ? { exact: deviceId } : undefined,
        echoCancellation: false,
        noiseSuppression: true,
        autoGainControl: false,
      },
    });
    this.ctx = new AudioContext();
    this.analyser = this.ctx.createAnalyser();
    this.analyser.fftSize = 2048;
    this.analyser.smoothingTimeConstant = 0.4;
    this.ctx.createMediaStreamSource(this.stream).connect(this.analyser);
    this.running = true;
  }

  stop() {
    this.running = false;
    this.stream?.getTracks().forEach((t) => t.stop());
    this.ctx?.close();
    this.stream = null;
    this.ctx = null;
    this.analyser = null;
    this.levelDb = -100;
  }

  static async devices(): Promise<MediaDeviceInfo[]> {
    if (!navigator.mediaDevices?.enumerateDevices) return [];
    const all = await navigator.mediaDevices.enumerateDevices();
    return all.filter((d) => d.kind === 'audioinput');
  }

  update(dt: number) {
    const s = this.settings();
    const target: Record<Viseme, number> = { aa: 0, ih: 0, ou: 0, ee: 0, oh: 0 };

    if (this.analyser && this.ctx) {
      this.analyser.getFloatTimeDomainData(this.time);
      let sum = 0;
      for (let i = 0; i < this.time.length; i++) sum += this.time[i] * this.time[i];
      const rms = Math.sqrt(sum / this.time.length);
      this.levelDb = 20 * Math.log10(rms + 1e-9);

      const open = Math.min(1, Math.max(0, ((this.levelDb - s.threshold) / s.range) * s.gain));
      if (open > 0) {
        const shape = s.vowels ? this.classify() : null;
        if (shape) for (const v of VISEMES) target[v] = shape[v] * open;
        else target.aa = open;
      }
    }

    // Exponential smoothing; faster attack than release so speech reads crisply.
    const base = 1 - Math.min(0.95, s.smoothing);
    let vol = 0;
    for (const v of VISEMES) {
      const rate = target[v] > this.weights[v] ? 30 * base : 14 * base;
      const k = 1 - Math.exp(-rate * dt);
      this.weights[v] += (target[v] - this.weights[v]) * k;
      vol = Math.max(vol, this.weights[v]);
    }
    this.volume = vol;
  }

  private classify(): Record<Viseme, number> | null {
    const a = this.analyser!;
    a.getFloatFrequencyData(this.freq);
    const binHz = this.ctx!.sampleRate / a.fftSize;
    const n = this.freq.length;

    // Linear magnitude, smoothed into a rough spectral envelope.
    const mag = new Float32Array(n);
    for (let i = 0; i < n; i++) mag[i] = Math.pow(10, this.freq[i] / 20);
    const env = new Float32Array(n);
    const w = Math.max(2, Math.round(120 / binHz));
    let acc = 0;
    for (let i = 0; i < n; i++) {
      acc += mag[i];
      if (i >= w) acc -= mag[i - w];
      env[Math.max(0, i - (w >> 1))] = acc / w;
    }

    const peak = (lo: number, hi: number) => {
      let best = -1;
      let bestV = 0;
      for (let i = Math.floor(lo / binHz); i <= Math.ceil(hi / binHz) && i < n; i++) {
        if (env[i] > bestV) {
          bestV = env[i];
          best = i;
        }
      }
      return best < 0 ? null : best * binHz;
    };

    const f1 = peak(250, 950);
    if (f1 == null) return null;
    const f2 = peak(Math.max(800, f1 + 250), 2800);
    if (f2 == null) return null;

    const out = {} as Record<Viseme, number>;
    let total = 0;
    for (const v of VISEMES) {
      const [p1, p2] = VOWELS[v];
      const d1 = Math.log(f1 / p1) / 0.28;
      const d2 = Math.log(f2 / p2) / 0.22;
      out[v] = Math.exp(-(d1 * d1 + d2 * d2));
      total += out[v];
    }
    if (total < 1e-4) return null;
    // Normalise so the strongest vowel carries the full mouth opening, and
    // blend in a bit of "aa" so quiet/ambiguous speech still moves the jaw.
    let max = 0;
    for (const v of VISEMES) max = Math.max(max, out[v]);
    for (const v of VISEMES) out[v] = Math.pow(out[v] / max, 3) * 0.85;
    out.aa = Math.min(1, out.aa + 0.15);
    return out;
  }
}
