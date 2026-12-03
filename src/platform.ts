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
