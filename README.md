# FauxVtuber

A lightweight Windows VTuber overlay for VRoid models. One small `.exe` (~3.5 MB), built with
[Tauri](https://tauri.app) + [three.js](https://threejs.org) + [three-vrm](https://github.com/pixiv/three-vrm).
It uses the WebView2 runtime that ships with Windows 10/11.

## Download

A prebuilt Windows x64 exe is at [`dist/FauxVtuber.exe`](dist/FauxVtuber.exe). It's a single file with nothing to install.

## Features

- **VRoid / VRM models** (VRM 0.x and 1.0) rendered on a **transparent background**, or a solid
  chroma-key colour.
- **Move, rotate and resize** the avatar with the mouse or sliders. You can save transforms as
  presets (corner, centre, big and so on) and switch between them with a smooth glide.
- **Toggle clothing items**: VRoid splits tops, bottoms, shoes, accessories, hair and so on into
  separate parts, and each one can be shown or hidden.
- **Microphone lip sync** drives the model's built-in `aa / ih / ou / ee / oh` visemes. LPC
  formant tracking identifies the vowel, and hysteresis holds a sustained sound on one steady mouth
  shape. Loudness, with a gated envelope, sets how far the mouth opens. You can optionally
  calibrate each vowel to your own voice.
- **Gaze**: the eyes and/or head can follow the camera, the mouse cursor (anywhere on screen, even
  while the window is unfocused) or a fixed direction you set. Optional ambient drift lets the eyes
  glance around and the head wander a little.
- **Gamepad bindings that work in the background**. XInput is polled natively, so a controller
  still works while a game has focus. Buttons, triggers and stick directions can be bound, and each
  binding can have several alternative inputs and button combos (for example `LB + A`, which fires
  only while both are held). Sliding between alternatives, such as rolling a stick around, doesn't
  interrupt a held action. Bindings can trigger:
  - facial expressions (hold or toggle)
  - emotes and actions: play an animation once, or loop it while the button is held (for walk
    cycles and similar), then return to the base animation. Play-once emotes take priority and are
    never cut off by looping animations.
  - swapping the looping base animation
  - toggling clothing items or props
  - rotating the avatar (continuously while held, or in steps)
  - switching to a saved transform, or cycling to the next or previous one

  Bindings are grouped into **profiles**, so you can keep a different set for each game. Profiles
  can be exported to and imported from `.json` files.
- **Mixamo `.fbx` animations**, retargeted automatically. This works with Mixamo's own rig and with
  VRoid rigs (`J_Bip_*` bones) uploaded to Mixamo. `.vrma` (VRM Animation) works too. The
  "In place" option removes root motion.
- **Props** in `.glb`, `.gltf`, `.fbx`, `.obj` or `.vrm`. A prop can sit freely in the scene or be
  attached to a bone, such as the right hand or the head.
- **Materials**: base, shade, emissive, rim and outline for MToon materials, plus roughness and
  metalness for standard materials, on both the avatar and props.
- **Lighting**: ambient, key and rim/back light, each with colour, intensity and direction.
- Spring bones (hair, skirts) keep their collision sizes correct when the avatar is resized.
- Procedural idle (breathing and sway), auto-blink and eyes that follow the camera.
- Everything is saved between runs, including imported files (kept in the app's local storage).

## Using it

1. Run `fauxvtuber.exe`. Drag in a `.vrm` exported from VRoid Studio, or click **Import VRM…**.
2. **Anim** tab: import Mixamo animations. On mixamo.com choose *FBX Binary*; *Without Skin* is
   fine. Pick one as the looping base animation.
3. **Gamepad** tab: click **+ Add binding**, press a controller button, then choose an action.
4. **Mic** tab: enable lip sync and raise the noise gate until the meter stays under the white line
   while you are silent.
5. Press **F1** (or **Ctrl+Shift+F10** from anywhere) to hide the panel. Turn on **click-through**
   in the Window tab so mouse clicks pass through the window to whatever is behind it.
   **Ctrl+Shift+F9** turns click-through back off. All of these hotkeys can be changed in
   **Window → Hotkeys**.

### Mouse controls

| Action | Effect |
| --- | --- |
| Left-drag | Move the selected target (avatar or a prop, chosen with "Mouse moves") |
| Right-drag / Shift-drag | Rotate |
| Wheel | Resize |
| Ctrl + wheel | Move toward or away from the camera |

### OBS

Add a **Window Capture** or **Game Capture** of FauxVtuber with *Allow Transparency* enabled. If your
capture method doesn't keep transparency, set **Window → Background → Solid colour** and add a
*Chroma Key* filter.

### Notes

- Background gamepad input uses XInput, which covers Xbox controllers and anything that emulates one
  (Steam Input, DS4Windows and so on). Other controllers only work while the window is focused.
- Windows shows a permission prompt the first time the microphone is used.

## Building

Requirements: Node 20+ and Rust stable.

```bash
npm install
npm run tauri dev        # run in development
npm run tauri build      # on Windows: produces the .exe and an NSIS installer
```

Cross-compiling from Linux (needs `clang`, `lld` and `cargo install cargo-xwin`):

```bash
npm run build:win        # -> src-tauri/target/x86_64-pc-windows-msvc/release/fauxvtuber.exe
```

The frontend also runs in a normal browser (`npm run dev`, then open http://localhost:1420) for
quick iteration. In the browser, the gamepad only works while the page is focused.

GitHub Actions (`.github/workflows/build-windows.yml`) builds the Windows exe and installer on every
push and uploads them as artifacts.
