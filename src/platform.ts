// Thin wrapper over the Tauri window API so the app also runs in a browser.

export const isTauri = () => '__TAURI_INTERNALS__' in window;

async function win() {
  if (!isTauri()) return null;
  const { getCurrentWindow } = await import('@tauri-apps/api/window');
  return getCurrentWindow();
}

export const windowApi = {
  async startDrag() {
    await (await win())?.startDragging();
  },
  async startResize() {
    await (await win())?.startResizeDragging('SouthEast' as any);
  },
  async close() {
    const w = await win();
    if (w) await w.close();
    else window.close();
  },
  async minimize() {
    await (await win())?.minimize();
  },
  async toggleMaximize() {
    await (await win())?.toggleMaximize();
  },
  async setAlwaysOnTop(v: boolean) {
    await (await win())?.setAlwaysOnTop(v);
  },
  async setClickThrough(v: boolean) {
    await (await win())?.setIgnoreCursorEvents(v);
  },
  async onHotkey(fn: (name: string) => void) {
    if (!isTauri()) return;
    const { listen } = await import('@tauri-apps/api/event');
    await listen<string>('hotkey', (e) => fn(e.payload));
  },
};

// ------------------------------------------------------------ global cursor

/** Last known cursor position in CSS pixels relative to the window's client area.
 * In the desktop app this tracks the mouse anywhere on screen (even when the
 * window is unfocused or click-through); in a browser only over the page. */
export const cursor = { x: window.innerWidth / 2, y: window.innerHeight / 2 };
let polling = false;
let lastOrigin = 0;
let origin = { x: 0, y: 0, scale: 1 };

window.addEventListener('pointermove', (e) => {
  if (!isTauri()) {
    cursor.x = e.clientX;
    cursor.y = e.clientY;
  }
});

/** Call every frame; issues at most one native query at a time. */
export function pollCursor() {
  if (!isTauri() || polling) return;
  polling = true;
  (async () => {
    const mod = await import('@tauri-apps/api/window');
    const now = performance.now();
    if (now - lastOrigin > 500) {
      const w = mod.getCurrentWindow();
      const [pos, scale] = await Promise.all([w.innerPosition(), w.scaleFactor()]);
      origin = { x: pos.x, y: pos.y, scale };
      lastOrigin = now;
    }
    const c = await mod.cursorPosition();
    cursor.x = (c.x - origin.x) / origin.scale;
    cursor.y = (c.y - origin.y) / origin.scale;
  })()
    .catch(() => {})
    .finally(() => (polling = false));
}
