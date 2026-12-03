// Microphone -> VRM viseme weights (aa, ih, ou, ee, oh).
//
// Pipeline per frame:
//   1. Loudness (RMS) with a hysteresis gate decides how open the mouth is.
//   2. Formants F1/F2 are estimated with LPC (linear prediction), which models
//      the vocal tract's resonances directly and so is not thrown off by voice
//      pitch harmonics the way raw FFT peak-picking is.
//   3. Formants are median-filtered over a few frames, matched against vowel
//      prototypes (optionally calibrated to the user's voice), and a single
//      vowel is chosen with hysteresis so sustained sounds hold one shape.

import type { LipSyncSettings } from './settings';

export const VISEMES = ['aa', 'ih', 'ou', 'ee', 'oh'] as const;
export type Viseme = (typeof VISEMES)[number];
export type Formants = [number, number];

// Typical formant centres (Hz) for each vowel; replaced by calibration data.
export const DEFAULT_VOWELS: Record<Viseme, Formants> = {
  aa: [780, 1250],
  ih: [320, 2300],
  ou: [360, 1350],
  ee: [500, 1900],
  oh: [520, 900],
};

const LPC_ORDER = 12;
const MEDIAN_FRAMES = 5;

export class LipSync {
  weights: Record<Viseme, number> = { aa: 0, ih: 0, ou: 0, ee: 0, oh: 0 };
  volume = 0; // 0..1 mouth openness after gating/smoothing
  levelDb = -100; // raw input level for the meter
  vowel: Viseme | null = null; // currently held vowel
  formants: Formants | null = null; // smoothed F1/F2 for display
  running = false;

  private ctx: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private stream: MediaStream | null = null;
  private time = new Float32Array(2048);
  private gateOpen = false;
  private noisyFrames = 0;
  private open = 0;
  private f1Hist: number[] = [];
  private f2Hist: number[] = [];
  private candidate: Viseme | null = null;
  private candidateFrames = 0;
  private calib: { vowel: Viseme; samples: Formants[]; until: number; resolve: (f: Formants | null) => void } | null = null;

  constructor(private settings: () => LipSyncSettings) {}

  async start(deviceId: string) {
    this.stop();
    const s = this.settings();
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        deviceId: deviceId ? { exact: deviceId } : undefined,
        // Browser noise suppression treats sustained tones as noise and pumps
        // them, which makes held vowels "warble". Off by default.
        noiseSuppression: s.noiseSuppression,
        echoCancellation: false,
        autoGainControl: false,
      },
    });
    this.ctx = new AudioContext();
    this.analyser = this.ctx.createAnalyser();
    this.analyser.fftSize = 2048;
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
    this.calib?.resolve(null);
    this.calib = null;
  }

  static async devices(): Promise<MediaDeviceInfo[]> {
    if (!navigator.mediaDevices?.enumerateDevices) return [];
    const all = await navigator.mediaDevices.enumerateDevices();
    return all.filter((d) => d.kind === 'audioinput');
  }

  /** Record the user's formants while they hold a vowel. */
  calibrate(vowel: Viseme, ms = 1500): Promise<Formants | null> {
    this.calib?.resolve(null);
    return new Promise((resolve) => {
      this.calib = { vowel, samples: [], until: performance.now() + ms, resolve };
    });
  }

  update(dt: number) {
    const s = this.settings();
    let targetOpen = 0;
    let fricative = false;

    if (this.analyser && this.ctx) {
      this.analyser.getFloatTimeDomainData(this.time);
      let sum = 0;
      let zc = 0;
      for (let i = 0; i < this.time.length; i++) {
        sum += this.time[i] * this.time[i];
        if (i && this.time[i] >= 0 !== this.time[i - 1] >= 0) zc++;
      }
      const rms = Math.sqrt(sum / this.time.length);
      this.levelDb = 20 * Math.log10(rms + 1e-9);
      const zcr = (zc * this.ctx.sampleRate) / this.time.length; // crossings per second

      // Hysteresis gate: open at the threshold, close 4 dB below it.
      if (this.levelDb > s.threshold) this.gateOpen = true;
      else if (this.levelDb < s.threshold - 4) this.gateOpen = false;

      if (this.gateOpen) {
        targetOpen = Math.min(1, Math.max(0.15, ((this.levelDb - s.threshold) / s.range) * s.gain));
        // s, sh, f... noisy with no clear vowel. Only trust this when clearly
        // above the gate; quiet tails of vowels also look noisy.
        // Real fricatives last well over 50 ms, so require a few frames in a row.
        this.noisyFrames = zcr > 4500 && this.levelDb > s.threshold + 8 ? this.noisyFrames + 1 : 0;
        fricative = this.noisyFrames >= 3;
        if (!fricative) {
          const f = estimateFormants(this.time, this.ctx.sampleRate);
          if (f) this.pushFormants(f);
        }
      } else {
        this.f1Hist.length = 0;
        this.f2Hist.length = 0;
        this.formants = null;
      }
    }

    // Mouth opening envelope: fast attack, release controlled by "smoothing".
    const attack = 0.012;
    const release = 0.03 + s.smoothing * 0.25;
    const tau = targetOpen > this.open ? attack : release;
    this.open += (targetOpen - this.open) * (1 - Math.exp(-dt / tau));
    if (this.open < 0.002) this.open = 0;

    // Choose the vowel shape.
    let shape: Viseme = 'aa';
    if (!s.vowels) shape = 'aa';
    else if (fricative) shape = 'ih';
    else if (this.formants) shape = this.chooseVowel(this.formants, s);
    else if (this.vowel) shape = this.vowel;
    if (targetOpen === 0 && this.open === 0) this.vowel = null;

    const amount = fricative ? this.open * 0.5 : this.open;
    // Short crossfade between vowel shapes (~40 ms) so changes are crisp but not popping.
    const k = 1 - Math.exp(-dt / 0.04);
    let vol = 0;
    for (const v of VISEMES) {
      const target = v === shape ? amount : 0;
      this.weights[v] += (target - this.weights[v]) * k;
      if (this.weights[v] < 0.002) this.weights[v] = 0;
      vol = Math.max(vol, this.weights[v]);
    }
    this.volume = vol;
  }

  private pushFormants(f: Formants) {
    this.f1Hist.push(f[0]);
    this.f2Hist.push(f[1]);
    if (this.f1Hist.length > MEDIAN_FRAMES) this.f1Hist.shift();
    if (this.f2Hist.length > MEDIAN_FRAMES) this.f2Hist.shift();
    this.formants = [median(this.f1Hist), median(this.f2Hist)];

    if (this.calib) {
      this.calib.samples.push(f);
      if (performance.now() > this.calib.until) {
        const c = this.calib;
        this.calib = null;
        c.resolve(c.samples.length >= 5 ? [median(c.samples.map((x) => x[0])), median(c.samples.map((x) => x[1]))] : null);
      }
    }
  }

  private chooseVowel(f: Formants, s: LipSyncSettings): Viseme {
    const protos = { ...DEFAULT_VOWELS, ...(s.calibration ?? {}) };
    const dist = (v: Viseme) => {
      const [p1, p2] = protos[v];
      const d1 = Math.log(f[0] / p1) / 0.3;
      const d2 = Math.log(f[1] / p2) / 0.25;
      return d1 * d1 + d2 * d2;
    };
    let best: Viseme = 'aa';
    let bestD = Infinity;
    for (const v of VISEMES) {
      const d = dist(v);
      if (d < bestD) {
        bestD = d;
        best = v;
      }
    }
    if (!this.vowel) {
      this.vowel = best;
      return best;
    }
    // Hysteresis: only switch when the new vowel is clearly better for a few frames.
    if (best !== this.vowel && bestD < dist(this.vowel) - 0.35) {
      if (this.candidate === best) this.candidateFrames++;
      else {
        this.candidate = best;
        this.candidateFrames = 1;
      }
      if (this.candidateFrames >= 2) {
        this.vowel = best;
        this.candidate = null;
      }
    } else {
      this.candidate = null;
    }
    return this.vowel;
  }
}

function median(a: number[]): number {
  const s = [...a].sort((x, y) => x - y);
  return s[s.length >> 1];
}

/** LPC formant estimate (F1, F2) from a time-domain frame. */
export function estimateFormants(frame: Float32Array, sampleRate: number): Formants | null {
  // Decimate to ~11-12 kHz (formants of interest are below 4 kHz).
  const dec = Math.max(1, Math.round(sampleRate / 12000));
  const fs = sampleRate / dec;
  const n = Math.floor(frame.length / dec);
  const x = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let acc = 0;
    for (let j = 0; j < dec; j++) acc += frame[i * dec + j];
    x[i] = acc / dec;
  }
  // Pre-emphasis + Hamming window
  for (let i = n - 1; i > 0; i--) x[i] -= 0.97 * x[i - 1];
  for (let i = 0; i < n; i++) x[i] *= 0.54 - 0.46 * Math.cos((2 * Math.PI * i) / (n - 1));

  // Autocorrelation
  const p = LPC_ORDER;
  const r = new Float64Array(p + 1);
  for (let k = 0; k <= p; k++) {
    let acc = 0;
    for (let i = k; i < n; i++) acc += x[i] * x[i - k];
    r[k] = acc;
  }
  if (r[0] <= 1e-12) return null;
  r[0] *= 1.0001; // slight regularisation

  // Levinson-Durbin
  const a = new Float64Array(p + 1);
  const tmp = new Float64Array(p + 1);
  a[0] = 1;
  let err = r[0];
  for (let i = 1; i <= p; i++) {
    let acc = r[i];
    for (let j = 1; j < i; j++) acc += a[j] * r[i - j];
    const k = -acc / err;
    tmp.set(a);
    for (let j = 1; j < i; j++) a[j] = tmp[j] + k * tmp[i - j];
    a[i] = k;
    err *= 1 - k * k;
    if (err <= 0) return null;
  }

  // Evaluate the LPC envelope and find its peaks (resonances).
  const step = 20;
  const maxF = Math.min(4000, fs / 2 - step);
  const env: number[] = [];
  for (let f = 0; f <= maxF; f += step) {
    const w = (2 * Math.PI * f) / fs;
    let re = 0;
    let im = 0;
    for (let k = 0; k <= p; k++) {
      re += a[k] * Math.cos(w * k);
      im -= a[k] * Math.sin(w * k);
    }
    env.push(1 / (re * re + im * im));
  }
  const peaks: number[] = [];
  for (let i = 1; i < env.length - 1; i++) {
    if (env[i] > env[i - 1] && env[i] >= env[i + 1]) {
      // Parabolic interpolation for sub-bin accuracy
      const l = Math.log(env[i - 1]);
      const c = Math.log(env[i]);
      const rr = Math.log(env[i + 1]);
      const off = (0.5 * (l - rr)) / (l - 2 * c + rr || 1);
      peaks.push((i + off) * step);
    }
  }
  const f1 = peaks.find((f) => f >= 200 && f <= 1100);
  if (f1 == null) return null;
  const f2 = peaks.find((f) => f > f1 + 150 && f <= 3200);
  // Back vowels (o/u) can merge F1 and F2 into one peak; assume a close F2.
  return [f1, f2 ?? f1 * 1.7];
}
