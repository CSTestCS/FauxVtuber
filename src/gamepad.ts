// Gamepad input. In the desktop app the Rust side polls XInput in the
// background (works while unfocused) and emits events; in a plain browser we
// fall back to the Gamepad API, which only reports while the page is focused.

import { isTauri } from './platform';

export type PadListener = (button: string, pad: number, pressed: boolean) => void;

// Standard-mapping button index -> the same names the native backend uses.
const STD_NAMES = [
  'A', 'B', 'X', 'Y', 'LB', 'RB', 'LT', 'RT', 'Back', 'Start', 'LS', 'RS',
  'DPad_Up', 'DPad_Down', 'DPad_Left', 'DPad_Right', 'Guide',
];
const AXIS_NAMES: [number, string, string][] = [
  [0, 'LS_Left', 'LS_Right'],
  [1, 'LS_Up', 'LS_Down'],
  [2, 'RS_Left', 'RS_Right'],
  [3, 'RS_Up', 'RS_Down'],
];

export class GamepadInput {
  native = false;
  connected = new Set<number>();
  private listeners: PadListener[] = [];
  private prev = new Map<number, Set<string>>();
  onConnectionChange: () => void = () => {};

  on(fn: PadListener) {
    this.listeners.push(fn);
  }

  private emit(button: string, pad: number, pressed: boolean) {
    for (const l of this.listeners) l(button, pad, pressed);
  }

  async init() {
    if (isTauri()) {
      try {
        const { invoke } = await import('@tauri-apps/api/core');
        const { listen } = await import('@tauri-apps/api/event');
        this.native = await invoke<boolean>('native_gamepad_available');
        if (this.native) {
          await listen<{ pad: number; button: string; pressed: boolean }>('gamepad', (e) =>
            this.emit(e.payload.button, e.payload.pad, e.payload.pressed),
          );
          await listen<{ pad: number; connected: boolean }>('gamepad-connection', (e) => {
            if (e.payload.connected) this.connected.add(e.payload.pad);
            else this.connected.delete(e.payload.pad);
            this.onConnectionChange();
          });
        }
      } catch (e) {
        console.warn('Native gamepad backend unavailable', e);
        this.native = false;
      }
    }
    if (!this.native) {
      window.addEventListener('gamepadconnected', () => this.onConnectionChange());
      window.addEventListener('gamepaddisconnected', () => this.onConnectionChange());
    }
  }

  /** Called every frame; only does work for the browser fallback. */
  poll() {
    if (this.native || !navigator.getGamepads) return;
    const pads = navigator.getGamepads();
    const seen = new Set<number>();
    for (const gp of pads) {
      if (!gp) continue;
      seen.add(gp.index);
      const down = new Set<string>();
      gp.buttons.forEach((b, i) => {
        if ((b.pressed || b.value > 0.5) && STD_NAMES[i]) down.add(STD_NAMES[i]);
      });
      for (const [axis, neg, pos] of AXIS_NAMES) {
        const v = gp.axes[axis] ?? 0;
        if (v < -0.6) down.add(neg);
        if (v > 0.6) down.add(pos);
      }
      const prev = this.prev.get(gp.index) ?? new Set<string>();
      for (const b of down) if (!prev.has(b)) this.emit(b, gp.index, true);
      for (const b of prev) if (!down.has(b)) this.emit(b, gp.index, false);
      this.prev.set(gp.index, down);
    }
    const changed = seen.size !== this.connected.size || [...seen].some((i) => !this.connected.has(i));
    this.connected = seen;
    if (changed) this.onConnectionChange();
  }
}
