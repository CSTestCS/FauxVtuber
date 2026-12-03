// Persistent app settings (localStorage) and imported file blobs (IndexedDB).

export interface AvatarTransform {
  x: number;
  y: number;
  z: number;
  rotY: number; // degrees
  scale: number;
}

export interface PropTransform {
  x: number;
  y: number;
  z: number;
  rx: number; // degrees
  ry: number;
  rz: number;
  scale: number;
}

export interface AnimMeta {
  id: string;
  name: string;
  inPlace: boolean; // strip horizontal root motion
}

export interface PropMeta {
  id: string;
  name: string;
  ext: string;
  parent: string; // 'world' or a VRM humanoid bone name
  visible: boolean;
  transform: PropTransform;
  materials?: Record<string, MaterialOverride>;
}

export interface MaterialOverride {
  color?: string;
  shade?: string;
  emissive?: string;
  emissiveIntensity?: number;
  rim?: string;
  rimMix?: number;
  outlineColor?: string;
  outlineWidth?: number;
  roughness?: number;
  metalness?: number;
}

export type ActionType =
  | 'base' // switch the looping base animation
  | 'emote' // play an animation once, then return to the base
  | 'expression' // facial expression
  | 'clothing' // toggle a clothing item
  | 'prop' // toggle a prop
  | 'clearExpressions'
  | 'rotate' // rotate the avatar (target: 'left' | 'right')
  | 'transform'; // apply a saved transform (target: preset id | 'next' | 'prev')

export interface Binding {
  id: string;
  /**
   * Alternative inputs: the binding is active while ANY entry is satisfied.
   * Each entry is a combo whose buttons must ALL be held at the same time.
   */
  inputs: string[][];
  /** @deprecated single-button bindings from older versions */
  button?: string;
  pad: number; // -1 = any controller
  type: ActionType;
  target: string; // anim id / expression name / mesh key / prop id
  mode: 'toggle' | 'hold';
  weight: number;
}

export interface LightSettings {
  ambientColor: string;
  ambientIntensity: number;
  keyColor: string;
  keyIntensity: number;
  keyAzimuth: number;
  keyElevation: number;
  rimColor: string;
  rimIntensity: number;
  rimAzimuth: number;
  rimElevation: number;
}

export interface LipSyncSettings {
  enabled: boolean;
  deviceId: string;
  threshold: number; // dB gate
  range: number; // dB above gate for a fully open mouth
  gain: number;
  smoothing: number; // 0..1
  vowels: boolean; // detect vowel shapes (otherwise only "aa")
  noiseSuppression: boolean;
  calibration?: Partial<Record<'aa' | 'ih' | 'ou' | 'ee' | 'oh', [number, number]>>;
}

export interface ViewSettings {
  background: 'transparent' | 'color';
  bgColor: string;
  alwaysOnTop: boolean;
  fov: number;
  camHeight: number;
  camDistance: number;
  lookAtCamera: boolean; // legacy
  gazeMode: 'camera' | 'mouse' | 'fixed' | 'forward';
  gazeYaw: number; // degrees, used by 'fixed'
  gazePitch: number;
  eyesFollow: boolean;
  headFollow: boolean;
  headAmount: number; // 0..1
  autoBlink: boolean;
  idleMotion: boolean;
  showGuides: boolean;
  drift: boolean; // ambient eye/head wandering
  driftAmount: number; // 0..1
  smoothTransforms: boolean; // animate between transform presets / gamepad rotation steps
  hotkeys: Hotkeys;
}

export interface Hotkeys {
  toggleUi: string; // global
  clickThrough: string; // global
  panel: string; // only while the window is focused
}

export interface TransformPreset {
  id: string;
  name: string;
  transform: AvatarTransform;
}

export interface BindingProfile {
  id: string;
  name: string;
  bindings: Binding[];
}

export interface Settings {
  modelId: string | null;
  avatar: AvatarTransform;
  clothing: Record<string, Record<string, boolean>>; // modelId -> meshKey -> visible
  materials: Record<string, Record<string, MaterialOverride>>; // modelId -> material -> override
  animations: AnimMeta[];
  baseAnimId: string | null;
  props: PropMeta[];
  bindings: Binding[]; // live bindings of the active profile
  bindingProfiles: BindingProfile[];
  activeProfileId: string;
  transformPresets: TransformPreset[];
  lighting: LightSettings;
  lipsync: LipSyncSettings;
  view: ViewSettings;
}

export const defaultLighting = (): LightSettings => ({
  ambientColor: '#ffffff',
  ambientIntensity: 1.2,
  keyColor: '#ffffff',
  keyIntensity: 2.5,
  keyAzimuth: 30,
  keyElevation: 40,
  rimColor: '#9fb7ff',
  rimIntensity: 0,
  rimAzimuth: 160,
  rimElevation: 30,
});

const defaults = (): Settings => ({
  modelId: null,
  avatar: { x: 0, y: 0, z: 0, rotY: 0, scale: 1 },
  clothing: {},
  materials: {},
  animations: [],
  baseAnimId: null,
  props: [],
  bindings: [],
  bindingProfiles: [],
  activeProfileId: '',
  transformPresets: [],
  lighting: defaultLighting(),
  lipsync: {
    enabled: false,
    deviceId: '',
    threshold: -50,
    range: 28,
    gain: 1,
    smoothing: 0.3,
    vowels: true,
    noiseSuppression: false,
  },
  view: {
    background: 'transparent',
    bgColor: '#00ff00',
    alwaysOnTop: false,
    fov: 30,
    camHeight: 1.0,
    camDistance: 4.2,
    lookAtCamera: true,
    gazeMode: 'camera',
    gazeYaw: 0,
    gazePitch: 0,
    eyesFollow: true,
    headFollow: false,
    headAmount: 0.6,
    autoBlink: true,
    idleMotion: true,
    showGuides: true,
    drift: false,
    driftAmount: 0.5,
    smoothTransforms: true,
    hotkeys: { toggleUi: 'Ctrl+Shift+F10', clickThrough: 'Ctrl+Shift+F9', panel: 'F1' },
  },
});

const KEY = 'fauxvtuber.settings.v1';

function merge<T>(base: T, saved: any): T {
  if (saved == null || typeof saved !== 'object' || Array.isArray(base)) return (saved ?? base) as T;
  const out: any = { ...base };
  for (const k of Object.keys(saved)) {
    const b = (base as any)[k];
    out[k] = b && typeof b === 'object' && !Array.isArray(b) ? merge(b, saved[k]) : saved[k];
  }
  return out;
}

export function loadSettings(): Settings {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) {
      const s = merge(defaults(), JSON.parse(raw));
      for (const b of s.bindings) {
        if (!Array.isArray(b.inputs)) b.inputs = b.button ? [[b.button]] : [];
        delete b.button;
      }
      ensureProfile(s);
      return s;
    }
  } catch (e) {
    console.warn('Could not read settings', e);
  }
  const d = defaults();
  ensureProfile(d);
  return d;
}

function ensureProfile(s: Settings) {
  if (!s.bindingProfiles.length) s.bindingProfiles.push({ id: uid(), name: 'Default', bindings: s.bindings });
  if (!s.bindingProfiles.some((p) => p.id === s.activeProfileId)) s.activeProfileId = s.bindingProfiles[0].id;
}

let saveTimer: number | undefined;
export function saveSettings(s: Settings) {
  clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => localStorage.setItem(KEY, JSON.stringify(s)), 250);
}

export function uid(): string {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
}

// ---------------------------------------------------------------- IndexedDB

export interface StoredFile {
  id: string;
  name: string;
  kind: 'model' | 'animation' | 'prop';
  blob: Blob;
}

let dbPromise: Promise<IDBDatabase> | null = null;
function db(): Promise<IDBDatabase> {
  dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open('fauxvtuber', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('files', { keyPath: 'id' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return db().then(
    (d) =>
      new Promise<T>((resolve, reject) => {
        const req = fn(d.transaction('files', mode).objectStore('files'));
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      }),
  );
}

export const putFile = (f: StoredFile) => tx('readwrite', (s) => s.put(f));
export const getFile = (id: string) => tx<StoredFile | undefined>('readonly', (s) => s.get(id));
export const deleteFile = (id: string) => tx('readwrite', (s) => s.delete(id));
export const listFiles = () => tx<StoredFile[]>('readonly', (s) => s.getAll());
