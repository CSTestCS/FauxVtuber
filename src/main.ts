import './style.css';
import * as THREE from 'three';
import type { VRMHumanBoneName } from '@pixiv/three-vrm';
import { Avatar, readMaterial, writeMaterial } from './avatar';
import { Stage } from './stage';
import { Prop, PROP_EXTENSIONS } from './props';
import { LipSync, VISEMES } from './lipsync';
import { GamepadInput } from './gamepad';
import { loadAnimationClip } from './mixamo';
import { windowApi, isTauri, cursor, pollCursor } from './platform';
import {
  loadSettings, saveSettings, uid, putFile, getFile, deleteFile, defaultLighting,
  type Binding, type ActionType, type MaterialOverride, type PropMeta,
} from './settings';
import { h, section, row, slider, color, check, select, selectEl, button, pickFiles, toast, type Option } from './ui';

// ===================================================================== state

const S = loadSettings();
const save = () => {
  // The live binding list always belongs to the active profile.
  const prof = S.bindingProfiles.find((p) => p.id === S.activeProfileId);
  if (prof) prof.bindings = S.bindings;
  saveSettings(S);
};
{
  const prof = S.bindingProfiles.find((p) => p.id === S.activeProfileId);
  if (prof) S.bindings = prof.bindings;
}

const stage = new Stage(document.getElementById('view') as HTMLCanvasElement);
const lipsync = new LipSync(() => S.lipsync);
const pads = new GamepadInput();
const props = new Map<string, Prop>();
let avatar: Avatar | null = null;
let modelName = '';
let dragTarget: string = 'avatar'; // 'avatar' or a prop id
let uiVisible = true;
let clickThrough = false;
let lastInput = '';
let capture: { id: string; index: number; buttons: Set<string>; down: Set<string> } | null = null;
let previousBase: string | null = null;

const ATTACH_BONES: VRMHumanBoneName[] = [
  'head', 'neck', 'upperChest', 'chest', 'spine', 'hips',
  'rightHand', 'leftHand', 'rightLowerArm', 'leftLowerArm', 'rightUpperArm', 'leftUpperArm',
  'rightFoot', 'leftFoot', 'rightLowerLeg', 'leftLowerLeg', 'rightUpperLeg', 'leftUpperLeg',
];

// ===================================================================== avatar

// The transform actually shown; it eases toward S.avatar for gamepad-driven
// changes (preset switches, rotation) and snaps for mouse/slider edits.
const shown = { ...S.avatar };

function applyShown() {
  if (!avatar) return;
  avatar.root.position.set(shown.x, shown.y, shown.z);
  avatar.root.rotation.set(0, THREE.MathUtils.degToRad(shown.rotY), 0);
  avatar.root.scale.setScalar(shown.scale);
}

/** Apply S.avatar immediately (mouse, sliders, loading). */
function applyAvatarTransform() {
  Object.assign(shown, S.avatar);
  applyShown();
}

function easeAvatarTransform(dt: number) {
  const t = S.avatar;
  // Keep rotation in -180..180 without visible jumps.
  if (t.rotY > 180 || t.rotY < -180) {
    const wrap = Math.round(t.rotY / 360) * 360;
    t.rotY -= wrap;
    shown.rotY -= wrap;
  }
  const k = S.view.smoothTransforms ? 1 - Math.exp(-8 * dt) : 1;
  let moved = false;
  for (const key of ['x', 'y', 'z', 'rotY', 'scale'] as const) {
    const d = t[key] - shown[key];
    if (Math.abs(d) > 1e-5) {
      shown[key] += d * k;
      moved = true;
    } else shown[key] = t[key];
  }
  if (moved) applyShown();
}

// ---------------------------------------------------------------- transform presets

let lastPresetId: string | null = null;

function applyPreset(id: string) {
  const p = S.transformPresets.find((x) => x.id === id);
  if (!p) return;
  lastPresetId = id;
  const cur = S.avatar.rotY;
  // Turn the short way round.
  const rot = cur + ((((p.transform.rotY - cur) % 360) + 540) % 360) - 180;
  Object.assign(S.avatar, p.transform, { rotY: rot });
  save();
  if (activeTab === 'avatar') renderTabDebounced();
}

function cyclePreset(dir: 1 | -1) {
  const list = S.transformPresets;
  if (!list.length) return;
  const i = list.findIndex((x) => x.id === lastPresetId);
  const next = list[(i < 0 ? (dir > 0 ? 0 : list.length - 1) : (i + dir + list.length) % list.length)];
  applyPreset(next.id);
}

function applyAvatarOptions() {
  if (!avatar) return;
  avatar.autoBlink = S.view.autoBlink;
  avatar.idleMotion = S.view.idleMotion;
  avatar.eyesFollow = S.view.eyesFollow;
  avatar.headFollow = S.view.headFollow;
  avatar.headAmount = S.view.headAmount;
  avatar.drift = S.view.drift;
  avatar.driftAmount = S.view.driftAmount;
}

async function loadModel(id: string) {
  const file = await getFile(id);
  if (!file) throw new Error('Model file missing from library');
  const next = await Avatar.load(await file.blob.arrayBuffer());
  avatar?.dispose();
  avatar = next;
  modelName = file.name;
  stage.scene.add(avatar.root);
  if (import.meta.env.DEV) Object.assign(window as any, { __avatar: avatar, __onPad: onPad, __lipsync: lipsync, __S: S, __renderTab: renderTab });
  applyAvatarTransform();
  applyAvatarOptions();

  const vis = S.clothing[id] ?? {};
  for (const m of avatar.meshes) if (m.key in vis) m.object.visible = vis[m.key];
  const mats = S.materials[id] ?? {};
  for (const [name, o] of Object.entries(mats)) avatar.applyMaterial(name, o);

  for (const p of props.values()) attachProp(p);
  await loadAllAnimations();
  avatar.setBase(S.baseAnimId && avatar.hasClip(S.baseAnimId) ? S.baseAnimId : null, 0);
}

async function importModel(file: File) {
  const id = uid();
  await putFile({ id, name: file.name, kind: 'model', blob: file });
  try {
    await loadModel(id);
  } catch (e) {
    await deleteFile(id);
    throw e;
  }
  if (S.modelId && S.modelId !== id) {
    await deleteFile(S.modelId);
    delete S.clothing[S.modelId];
    delete S.materials[S.modelId];
  }
  S.modelId = id;
  save();
  toast(`Loaded ${file.name}`);
}

// ===================================================================== animations

async function loadAnimation(id: string) {
  if (!avatar) return;
  const meta = S.animations.find((a) => a.id === id);
  const file = await getFile(id);
  if (!meta || !file) return;
  const clip = await loadAnimationClip(await file.blob.arrayBuffer(), meta.name, avatar.vrm, meta.inPlace);
  avatar.setClip(id, clip);
}

async function loadAllAnimations() {
  for (const a of S.animations) {
    try {
      await loadAnimation(a.id);
    } catch (e) {
      console.error(e);
      toast(`Animation "${a.name}" failed: ${(e as Error).message}`, true);
    }
  }
}

async function importAnimations(files: File[]) {
  for (const f of files) {
    const id = uid();
    await putFile({ id, name: f.name, kind: 'animation', blob: f });
    S.animations.push({ id, name: f.name.replace(/\.(fbx|vrma)$/i, ''), inPlace: true });
    try {
      await loadAnimation(id);
      toast(`Imported ${f.name}`);
    } catch (e) {
      S.animations = S.animations.filter((a) => a.id !== id);
      await deleteFile(id);
      toast(`Could not import ${f.name}: ${(e as Error).message}`, true);
    }
  }
  save();
}

function setBase(id: string | null) {
  if (S.baseAnimId !== id) previousBase = S.baseAnimId;
  S.baseAnimId = id;
  avatar?.setBase(id);
  save();
}

// ===================================================================== props

function attachProp(p: Prop) {
  const bone = p.meta.parent !== 'world' && avatar
    ? avatar.vrm.humanoid.getRawBoneNode(p.meta.parent as VRMHumanBoneName)
    : null;
  (bone ?? stage.scene).add(p.holder);
}

async function loadProp(meta: PropMeta) {
  const file = await getFile(meta.id);
  if (!file) return;
  const p = await Prop.load(meta, await file.blob.arrayBuffer());
  for (const m of p.materials) {
    const o = meta.materials?.[m.name || '(unnamed)'];
    if (o) writeMaterial(m, o);
  }
  props.set(meta.id, p);
  attachProp(p);
}

async function importProps(files: File[]) {
  for (const f of files) {
    const ext = f.name.slice(f.name.lastIndexOf('.')).toLowerCase();
    if (!PROP_EXTENSIONS.includes(ext)) {
      toast(`Unsupported prop type: ${f.name}`, true);
      continue;
    }
    const id = uid();
    await putFile({ id, name: f.name, kind: 'prop', blob: f });
    const meta: PropMeta = {
      id, ext, name: f.name.replace(/\.[^.]+$/, ''), parent: 'world', visible: true,
      transform: { x: 0.5, y: 0, z: 0.2, rx: 0, ry: 0, rz: 0, scale: 1 },
    };
    try {
      await loadProp(meta);
      S.props.push(meta);
      dragTarget = id;
      toast(`Imported prop ${f.name}`);
    } catch (e) {
      await deleteFile(id);
      toast(`Could not load ${f.name}: ${(e as Error).message}`, true);
    }
  }
  save();
}

async function removeProp(id: string) {
  props.get(id)?.dispose();
  props.delete(id);
  S.props = S.props.filter((p) => p.id !== id);
  S.bindings = S.bindings.filter((b) => !(b.type === 'prop' && b.target === id));
  if (dragTarget === id) dragTarget = 'avatar';
  await deleteFile(id);
  save();
}

function setPropVisible(id: string, v: boolean) {
  const p = props.get(id);
  if (!p) return;
  p.meta.visible = v;
  p.applyTransform();
  save();
}

// ===================================================================== clothing

function setClothing(key: string, visible: boolean) {
  if (!avatar || !S.modelId) return;
  avatar.setMeshVisible(key, visible);
  (S.clothing[S.modelId] ??= {})[key] = visible;
  save();
}

// ===================================================================== gamepad bindings

// Buttons currently held, per controller.
const heldButtons = new Map<number, Set<string>>();
// Whether each binding is currently considered active.
const bindingActive = new Map<string, boolean>();
const releaseTimers = new Map<string, number>();
// How long a "hold" binding stays active after its last input lets go. This
// lets you slide between alternative inputs (e.g. rolling a stick from Up to
// Right) without the held behaviour stopping and restarting.
const RELEASE_GRACE_MS = 150;

function comboHeld(combo: string[], padFilter: number): boolean {
  if (!combo.length) return false;
  for (const [pad, set] of heldButtons) {
    if (padFilter >= 0 && pad !== padFilter) continue;
    if (combo.every((btn) => set.has(btn))) return true;
  }
  return false;
}

const bindingSatisfied = (b: Binding) => b.inputs.some((c) => comboHeld(c, b.pad));
const usesGrace = (b: Binding) =>
  b.mode === 'hold' && ['expression', 'emote', 'clothing', 'prop'].includes(b.type);

// Continuous rotation from held "rotate" bindings: binding id -> degrees/second.
const rotating = new Map<string, number>();

/** Release everything currently held (used when switching binding profiles). */
function releaseAllBindings() {
  for (const t of releaseTimers.values()) clearTimeout(t);
  releaseTimers.clear();
  for (const b of S.bindings) if (bindingActive.get(b.id)) runBinding(b, false);
  bindingActive.clear();
  rotating.clear();
}

function onPad(button: string, pad: number, pressed: boolean) {
  const set = heldButtons.get(pad) ?? new Set<string>();
  heldButtons.set(pad, set);
  if (pressed) {
    set.add(button);
    lastInput = `Pad ${pad + 1}: ${[...set].join(' + ')}`;
  } else set.delete(button);

  if (capture) {
    // Record every button pressed until all of them are released, so combos
    // can be captured by pressing them together.
    if (pressed) {
      capture.buttons.add(button);
      capture.down.add(button);
    } else capture.down.delete(button);
    if (capture.down.size === 0 && capture.buttons.size) {
      const b = S.bindings.find((x) => x.id === capture!.id);
      if (b) b.inputs[capture.index] = sortCombo([...capture.buttons]);
      capture = null;
      save();
      renderTab();
    } else if (activeTab === 'gamepad') renderTabDebounced();
    return;
  }
  evaluateBindings();
}

function evaluateBindings() {
  for (const b of S.bindings) {
    const active = bindingSatisfied(b);
    const was = bindingActive.get(b.id) ?? false;
    if (active) {
      const t = releaseTimers.get(b.id);
      if (t != null) {
        clearTimeout(t);
        releaseTimers.delete(b.id);
      }
      if (!was) {
        bindingActive.set(b.id, true);
        runBinding(b, true);
      }
    } else if (was && !releaseTimers.has(b.id)) {
      const release = () => {
        releaseTimers.delete(b.id);
        if (bindingSatisfied(b)) return;
        bindingActive.set(b.id, false);
        runBinding(b, false);
      };
      if (usesGrace(b)) releaseTimers.set(b.id, window.setTimeout(release, RELEASE_GRACE_MS));
      else release();
    }
  }
}

const BUTTON_ORDER = ['LB', 'RB', 'LT', 'RT', 'Back', 'Start'];
function sortCombo(c: string[]): string[] {
  const rank = (x: string) => (BUTTON_ORDER.includes(x) ? BUTTON_ORDER.indexOf(x) : 100);
  return c.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

function runBinding(b: Binding, pressed: boolean) {
  switch (b.type) {
    case 'base':
      if (!pressed) return;
      if (b.mode === 'toggle' && S.baseAnimId === b.target) setBase(previousBase === b.target ? null : previousBase);
      else setBase(b.target);
      break;
    case 'emote':
      if (b.mode === 'hold') {
        // Loop while held (e.g. walk cycles), blend back to the base on release.
        if (pressed) avatar?.playEmote(b.target, true);
        else avatar?.stopEmote(b.target);
      } else if (pressed) avatar?.playEmote(b.target);
      break;
    case 'expression':
      if (!avatar) return;
      if (b.mode === 'hold') avatar.setExpression(b.target, pressed ? b.weight : 0);
      else if (pressed) avatar.setExpression(b.target, avatar.getExpression(b.target) > 0 ? 0 : b.weight);
      break;
    case 'clothing':
      if (!avatar) return;
      if (b.mode === 'hold' || pressed) setClothing(b.target, !avatar.isMeshVisible(b.target));
      break;
    case 'prop': {
      const p = props.get(b.target);
      if (!p) return;
      if (b.mode === 'hold' || pressed) setPropVisible(b.target, !p.meta.visible);
      break;
    }
    case 'clearExpressions':
      if (pressed) avatar?.clearExpressions();
      break;
    case 'rotate': {
      const sign = b.target === 'left' ? -1 : 1;
      if (b.mode === 'hold') {
        if (pressed) rotating.set(b.id, sign * b.weight);
        else rotating.delete(b.id);
      } else if (pressed) {
        S.avatar.rotY += sign * b.weight;
        save();
      }
      return;
    }
    case 'transform':
      if (!pressed) return;
      if (b.target === 'next') cyclePreset(1);
      else if (b.target === 'prev') cyclePreset(-1);
      else applyPreset(b.target);
      return;
  }
  if (activeTab === 'avatar' || activeTab === 'props') renderTab();
}

// ===================================================================== mouse interaction

const canvas = stage.renderer.domElement;
let drag: { mode: 'move' | 'rotate'; x: number; y: number } | null = null;

function targetObject(): THREE.Object3D | null {
  if (dragTarget === 'avatar') return avatar?.root ?? null;
  return props.get(dragTarget)?.holder ?? null;
}

canvas.addEventListener('contextmenu', (e) => e.preventDefault());
canvas.addEventListener('pointerdown', (e) => {
  if (!targetObject()) return;
  drag = { mode: e.button === 2 || e.shiftKey ? 'rotate' : 'move', x: e.clientX, y: e.clientY };
  canvas.setPointerCapture(e.pointerId);
});
canvas.addEventListener('pointerup', () => {
  if (drag) {
    drag = null;
    save();
    renderTab();
  }
});
canvas.addEventListener('pointermove', (e) => {
  if (!drag) return;
  const obj = targetObject();
  if (!obj) return;
  const dx = e.clientX - drag.x;
  const dy = e.clientY - drag.y;
  drag.x = e.clientX;
  drag.y = e.clientY;

  if (drag.mode === 'rotate') {
    if (dragTarget === 'avatar') S.avatar.rotY += dx * 0.5;
    else {
      const t = S.props.find((p) => p.id === dragTarget)!.transform;
      t.ry += dx * 0.5;
      t.rx += dy * 0.5;
    }
  } else {
    // Move in the camera plane at the object's depth.
    const cam = stage.camera;
    const world = obj.getWorldPosition(new THREE.Vector3());
    const dist = world.distanceTo(cam.position);
    const perPx = (2 * dist * Math.tan(THREE.MathUtils.degToRad(cam.fov / 2))) / window.innerHeight;
    const right = new THREE.Vector3().setFromMatrixColumn(cam.matrixWorld, 0);
    const up = new THREE.Vector3().setFromMatrixColumn(cam.matrixWorld, 1);
    world.addScaledVector(right, dx * perPx).addScaledVector(up, -dy * perPx);
    const local = obj.parent ? obj.parent.worldToLocal(world.clone()) : world;
    const t = dragTarget === 'avatar' ? S.avatar : S.props.find((p) => p.id === dragTarget)!.transform;
    t.x = local.x;
    t.y = local.y;
    t.z = local.z;
  }
  applyTargetTransform();
});
canvas.addEventListener(
  'wheel',
  (e) => {
    if (!targetObject()) return;
    e.preventDefault();
    const t = dragTarget === 'avatar' ? S.avatar : S.props.find((p) => p.id === dragTarget)!.transform;
    if (e.ctrlKey) t.z -= Math.sign(e.deltaY) * 0.1;
    else t.scale = Math.min(20, Math.max(0.05, t.scale * (e.deltaY > 0 ? 0.95 : 1.05)));
    applyTargetTransform();
    save();
    renderTabDebounced();
  },
  { passive: false },
);

function applyTargetTransform() {
  if (dragTarget === 'avatar') applyAvatarTransform();
  else props.get(dragTarget)?.applyTransform();
}

// ===================================================================== drag & drop files

window.addEventListener('dragover', (e) => {
  e.preventDefault();
  document.body.classList.add('dropping');
});
window.addEventListener('dragleave', (e) => {
  if (!e.relatedTarget) document.body.classList.remove('dropping');
});
window.addEventListener('drop', async (e) => {
  e.preventDefault();
  document.body.classList.remove('dropping');
  const files = [...(e.dataTransfer?.files ?? [])];
  await handleFiles(files);
});

async function handleFiles(files: File[]) {
  const ext = (f: File) => f.name.slice(f.name.lastIndexOf('.')).toLowerCase();
  try {
    const vrm = files.find((f) => ext(f) === '.vrm' && !avatar);
    const rest = files.filter((f) => f !== vrm);
    if (vrm) await importModel(vrm);
    const anims = rest.filter((f) => ext(f) === '.vrma' || (ext(f) === '.fbx' && avatar));
    if (anims.length) {
      if (!avatar) toast('Load a VRM model before importing animations', true);
      else await importAnimations(anims);
    }
    const propFiles = rest.filter((f) => !anims.includes(f));
    if (propFiles.length) await importProps(propFiles);
  } catch (e) {
    toast((e as Error).message, true);
  }
  renderTab();
}

// ===================================================================== panel / tabs

type Tab = 'avatar' | 'animation' | 'gamepad' | 'mic' | 'props' | 'look' | 'window';
const TABS: [Tab, string][] = [
  ['avatar', 'Avatar'],
  ['animation', 'Anim'],
  ['gamepad', 'Gamepad'],
  ['mic', 'Mic'],
  ['props', 'Props'],
  ['look', 'Look'],
  ['window', 'Window'],
];
let activeTab: Tab = 'avatar';
const content = document.getElementById('tab-content')!;
const tabBar = document.getElementById('tabs')!;
const liveEls: Record<string, HTMLElement> = {};

for (const [id, label] of TABS) {
  tabBar.append(
    h('button', {
      'data-tab': id,
      onclick: () => {
        activeTab = id;
        renderTab();
      },
    }, label),
  );
}

let renderTimer: number | undefined;
function renderTabDebounced() {
  clearTimeout(renderTimer);
  renderTimer = window.setTimeout(renderTab, 150);
}

function renderTab() {
  const scroll = content.scrollTop;
  for (const b of tabBar.querySelectorAll('button')) b.classList.toggle('active', b.dataset.tab === activeTab);
  for (const k of Object.keys(liveEls)) delete liveEls[k];
  content.replaceChildren(...TAB_RENDERERS[activeTab]());
  content.scrollTop = scroll;
  renderTargetSelect();
}

function renderTargetSelect() {
  const opts: Option[] = [{ value: 'avatar', label: 'Avatar' }, ...S.props.map((p) => ({ value: p.id, label: `Prop: ${p.name}` }))];
  if (!opts.some((o) => o.value === dragTarget)) dragTarget = 'avatar';
  document.getElementById('target')!.replaceChildren(
    h('span', {}, 'Mouse moves'),
    selectEl(opts, dragTarget, (v) => {
      dragTarget = v;
      renderTab();
    }),
  );
}

const fmtBone = (b: string) => b.replace(/([A-Z])/g, ' $1').replace(/^./, (c) => c.toUpperCase());

const TAB_RENDERERS: Record<Tab, () => Node[]> = {
  avatar: () => {
    const out: Node[] = [];
    out.push(
      section(
        'Model',
        h('div', { class: 'model-name' }, avatar ? modelName : 'No model loaded'),
        h('div', { class: 'btns' },
          button(avatar ? 'Replace VRM…' : 'Import VRM…', async () => {
            const [f] = await pickFiles('.vrm', false);
            if (f) {
              try {
                await importModel(f);
              } catch (e) {
                toast((e as Error).message, true);
              }
              renderTab();
            }
          }, 'primary'),
        ),
        h('p', { class: 'hint' }, 'Export your character from VRoid Studio as .vrm (VRM 0.x or 1.0). You can also drag & drop files onto the window.'),
      ),
    );
    if (!avatar) return out;
    const t = S.avatar;
    const upd = () => {
      applyAvatarTransform();
      save();
    };
    out.push(
      section(
        'Transform',
        slider('X', +t.x.toFixed(3), -3, 3, 0.01, (v) => ((t.x = v), upd())),
        slider('Y', +t.y.toFixed(3), -3, 3, 0.01, (v) => ((t.y = v), upd())),
        slider('Depth', +t.z.toFixed(3), -5, 3, 0.01, (v) => ((t.z = v), upd())),
        slider('Rotation', Math.round(t.rotY), -180, 180, 1, (v) => ((t.rotY = v), upd())),
        slider('Scale', +t.scale.toFixed(3), 0.05, 5, 0.01, (v) => ((t.scale = v), upd())),
        h('div', { class: 'btns' }, button('Reset transform', () => {
          Object.assign(S.avatar, { x: 0, y: 0, z: 0, rotY: 0, scale: 1 });
          upd();
          renderTab();
        })),
        h('p', { class: 'hint' }, 'Mouse: drag to move · right-drag (or Shift-drag) to rotate · wheel to resize · Ctrl+wheel for depth.'),
      ),
      presetSection(),
      section(
        'Behaviour',
      ),
      section(
        'Gaze',
        select('Look at', [
          { value: 'camera', label: 'Camera (viewer)' },
          { value: 'mouse', label: 'Mouse cursor' },
          { value: 'fixed', label: 'Fixed direction' },
          { value: 'forward', label: 'Straight ahead' },
        ], S.view.gazeMode, (v) => ((S.view.gazeMode = v as any), applyAvatarOptions(), save(), renderTab())),
        S.view.gazeMode === 'fixed' && slider('Left / right', S.view.gazeYaw, -60, 60, 1, (v) => ((S.view.gazeYaw = v), save())),
        S.view.gazeMode === 'fixed' && slider('Up / down', S.view.gazePitch, -40, 40, 1, (v) => ((S.view.gazePitch = v), save())),
        S.view.gazeMode !== 'forward' && check('Eyes follow', S.view.eyesFollow, (v) => ((S.view.eyesFollow = v), applyAvatarOptions(), save())),
        S.view.gazeMode !== 'forward' && check('Head follows', S.view.headFollow, (v) => ((S.view.headFollow = v), applyAvatarOptions(), save())),
        S.view.gazeMode !== 'forward' && S.view.headFollow && slider('Head amount', S.view.headAmount, 0, 1, 0.05, (v) => ((S.view.headAmount = v), applyAvatarOptions(), save())),
        S.view.gazeMode === 'mouse' && h('p', { class: 'hint' }, 'Tracks the mouse anywhere on your screen, even while another window is focused.'),
        check('Ambient drift (eyes and head wander a little)', S.view.drift, (v) => ((S.view.drift = v), applyAvatarOptions(), save(), renderTab())),
        S.view.drift && slider('Drift amount', S.view.driftAmount, 0.1, 1, 0.05, (v) => ((S.view.driftAmount = v), applyAvatarOptions(), save())),
      ),
      section(
        'Behaviour',
        check('Auto blink', S.view.autoBlink, (v) => ((S.view.autoBlink = v), applyAvatarOptions(), save())),
        check('Idle breathing / sway (when no animation)', S.view.idleMotion, (v) => ((S.view.idleMotion = v), applyAvatarOptions(), save())),
      ),
    );

    const groups = new Map<string, Node[]>();
    for (const m of avatar.meshes) {
      const list = groups.get(m.category) ?? [];
      list.push(check(m.label, m.object.visible, (v) => setClothing(m.key, v), m.key));
      groups.set(m.category, list);
    }
    const clothing = section('Clothing & parts');
    for (const [cat, items] of groups) {
      clothing.append(h('div', { class: 'subhead' }, cat), h('div', { class: 'grid2' }, ...items));
    }
    clothing.append(h('p', { class: 'hint' }, 'VRoid splits each outfit piece into its own material, so tops, bottoms, shoes and accessories can be toggled individually.'));
    out.push(clothing);

    out.push(
      section(
        'Expressions (preview)',
        h('div', { class: 'chips' },
          ...avatar.expressionNames.map((n) =>
            h('button', {
              class: avatar!.getExpression(n) > 0 ? 'chip on' : 'chip',
              onclick: () => {
                avatar!.setExpression(n, avatar!.getExpression(n) > 0 ? 0 : 1);
                renderTab();
              },
            }, n),
          ),
          button('Clear', () => (avatar!.clearExpressions(), renderTab()), 'chip'),
        ),
      ),
    );
    return out;
  },

  animation: () => {
    const out: Node[] = [];
    out.push(
      section(
        'Import',
        h('div', { class: 'btns' },
          button('Import Mixamo FBX / VRMA…', async () => {
            if (!avatar) return toast('Load a VRM model first', true);
            const files = await pickFiles('.fbx,.vrma', true);
            if (files.length) {
              await importAnimations(files);
              renderTab();
            }
          }, 'primary'),
        ),
        h('p', { class: 'hint' }, 'On mixamo.com choose "FBX Binary", "Without Skin" is fine. Animations are retargeted to your VRM automatically.'),
      ),
    );
    const list = section('Library');
    const baseOpt = (id: string | null, label: string) =>
      h('label', { class: 'check' },
        h('input', { type: 'radio', name: 'base', checked: S.baseAnimId === id, onchange: () => setBase(id) }),
        h('span', {}, label));
    list.append(h('div', { class: 'subhead' }, 'Base (looping) animation'), baseOpt(null, 'Procedural idle (no clip)'));
    for (const a of S.animations) {
      const loaded = avatar?.hasClip(a.id);
      list.append(
        h('div', { class: 'anim-row' },
          baseOpt(a.id, a.name + (loaded ? '' : ' ⚠')),
          h('div', { class: 'anim-tools' },
            button('▶ Once', () => avatar?.playEmote(a.id), 'small', 'Preview as an emote (plays once then returns to base)'),
            check('In place', a.inPlace, async (v) => {
              a.inPlace = v;
              save();
              try {
                await loadAnimation(a.id);
              } catch (e) {
                toast((e as Error).message, true);
              }
            }, 'Remove root motion so the character stays where you placed them'),
            button('✕', async () => {
              avatar?.removeClip(a.id);
              S.animations = S.animations.filter((x) => x.id !== a.id);
              S.bindings = S.bindings.filter((b) => !((b.type === 'base' || b.type === 'emote') && b.target === a.id));
              if (S.baseAnimId === a.id) S.baseAnimId = null;
              await deleteFile(a.id);
              save();
              renderTab();
            }, 'small danger', 'Delete'),
          ),
        ),
      );
    }
    if (!S.animations.length) list.append(h('p', { class: 'hint' }, 'No animations imported yet.'));
    out.push(list);
    return out;
  },

  gamepad: () => {
    const out: Node[] = [];
    const status = pads.native
      ? 'Background input: ON (XInput) — works while other windows are focused.'
      : isTauri()
        ? 'Using browser gamepad input (only while this window is focused).'
        : 'Browser mode: gamepad works only while this page is focused.';
    out.push(
      section(
        'Status',
        h('p', { class: 'hint' }, status),
        row('Controllers', h('span', { class: 'mono' }, pads.connected.size ? [...pads.connected].map((p) => `#${p + 1}`).join(' ') : 'none detected')),
        row('Last input', (liveEls.lastInput = h('span', { class: 'mono' }, lastInput || '—'))),
      ),
    );

    out.push(profileSection());
    const bindings = section('Bindings');
    for (const b of S.bindings) bindings.append(bindingRow(b));
    bindings.append(
      h('div', { class: 'btns' },
        button('+ Add binding', () => {
          const b: Binding = { id: uid(), inputs: [[]], pad: -1, type: 'expression', target: avatar?.expressionNames[0] ?? 'happy', mode: 'hold', weight: 1 };
          S.bindings.push(b);
          capture = { id: b.id, index: 0, buttons: new Set(), down: new Set() };
          save();
          renderTab();
        }, 'primary'),
      ),
      h('p', { class: 'hint' }, 'Click an input, then press a button (triggers and stick directions work too). Press several buttons together to record a combo, which only fires while all of them are held. Add alternative inputs to trigger the same action from different buttons; sliding between them (for example rolling a stick around) keeps a held action going without restarting it.'),
    );
    out.push(bindings);
    return out;
  },

  mic: () => {
    const L = S.lipsync;
    const devSel = h('select', {}, h('option', { value: '' }, 'Default microphone'));
    LipSync.devices().then((devs) => {
      for (const d of devs) {
        if (d.deviceId === 'default' || !d.deviceId) continue;
        devSel.append(h('option', { value: d.deviceId, selected: d.deviceId === L.deviceId }, d.label || 'Microphone'));
      }
      devSel.value = L.deviceId;
    });
    devSel.addEventListener('change', async () => {
      L.deviceId = devSel.value;
      save();
      if (L.enabled) await startMic();
    });
    const meter = h('div', { class: 'meter' }, h('div', { class: 'fill' }), h('div', { class: 'gate' }));
    liveEls.meter = meter;
    const vis = h('div', { class: 'visemes' }, ...VISEMES.map((v) => h('div', { class: 'vis' }, h('div', { class: 'bar', 'data-v': v }), h('span', {}, v))));
    liveEls.visemes = vis;
    return [
      section(
        'Microphone lip sync',
        check('Enable lip sync', L.enabled, async (v) => {
          L.enabled = v;
          save();
          if (v) await startMic();
          else lipsync.stop();
          renderTab();
        }),
        row('Device', devSel),
        row('Input level', meter),
        slider('Noise gate (dB)', L.threshold, -90, -10, 1, (v) => ((L.threshold = v), save())),
        slider('Range (dB)', L.range, 6, 60, 1, (v) => ((L.range = v), save())),
        slider('Gain', L.gain, 0.2, 4, 0.05, (v) => ((L.gain = v), save())),
        slider('Mouth release', L.smoothing, 0, 1, 0.05, (v) => ((L.smoothing = v), save())),
        check('Detect vowel shapes (A I U E O)', L.vowels, (v) => ((L.vowels = v), save())),
        check('Browser noise suppression', L.noiseSuppression, async (v) => {
          L.noiseSuppression = v;
          save();
          if (L.enabled) await startMic();
        }, 'Can make held sounds pump or warble; only enable for very noisy rooms'),
        row('Visemes', vis),
        row('Detected', (liveEls.vowel = h('span', { class: 'mono' }, '—'))),
        h('p', { class: 'hint' }, 'Raise the noise gate until the meter stays below the white line while you are silent. "Mouth release" sets how quickly the mouth closes after a sound ends.'),
      ),
      section(
        'Calibrate to your voice',
        h('p', { class: 'hint' }, 'Optional but recommended. Click a vowel, then hold that sound (like "aaah") steadily for 1.5 seconds. Lip sync must be enabled.'),
        h('div', { class: 'chips' },
          ...VISEMES.map((v) => {
            const done = L.calibration?.[v];
            const label = { aa: 'A (aa)', ih: 'I (ee)', ou: 'U (oo)', ee: 'E (eh)', oh: 'O (oh)' }[v];
            const b = h('button', { class: done ? 'chip on' : 'chip', title: done ? `F1 ${Math.round(done[0])} Hz, F2 ${Math.round(done[1])} Hz` : 'Not calibrated' }, label);
            b.addEventListener('click', async () => {
              if (!lipsync.running) return toast('Enable lip sync first', true);
              b.textContent = 'Hold…';
              b.classList.add('on');
              const f = await lipsync.calibrate(v);
              if (f) {
                (L.calibration ??= {})[v] = f;
                save();
                toast(`Calibrated ${label}: F1 ${Math.round(f[0])} Hz, F2 ${Math.round(f[1])} Hz`);
              } else toast('No clear voice detected — try again a little louder', true);
              renderTab();
            });
            return b;
          }),
          button('Reset', () => {
            delete L.calibration;
            save();
            renderTab();
          }, 'chip'),
        ),
      ),
    ];
  },

  props: () => {
    const out: Node[] = [
      section(
        'Import',
        h('div', { class: 'btns' },
          button('Import prop…', async () => {
            const files = await pickFiles(PROP_EXTENSIONS.join(','), true);
            if (files.length) {
              await importProps(files);
              renderTab();
            }
          }, 'primary'),
        ),
        h('p', { class: 'hint' }, 'Supports .glb, .gltf (embedded), .fbx, .obj and .vrm. Attach a prop to a bone (e.g. Right Hand) and it follows the avatar.'),
      ),
    ];
    for (const meta of S.props) {
      const p = props.get(meta.id);
      const t = meta.transform;
      const upd = () => {
        p?.applyTransform();
        save();
      };
      const bones: Option[] = [{ value: 'world', label: 'World (free)' }, ...ATTACH_BONES.map((b) => ({ value: b, label: fmtBone(b) }))];
      const sec = section(
        meta.name + (p ? '' : ' ⚠ (failed to load)'),
        h('div', { class: 'btns' },
          check('Visible', meta.visible, (v) => setPropVisible(meta.id, v)),
          button(dragTarget === meta.id ? 'Mouse: selected' : 'Select for mouse', () => {
            dragTarget = meta.id;
            renderTab();
          }, 'small'),
          button('Delete', async () => {
            await removeProp(meta.id);
            renderTab();
          }, 'small danger'),
        ),
        select('Attach to', bones, meta.parent, (v) => {
          meta.parent = v;
          const atBone = v !== 'world';
          Object.assign(t, atBone ? { x: 0, y: 0, z: 0 } : { x: 0.5, y: 0, z: 0.2 });
          if (p) {
            attachProp(p);
            p.applyTransform();
          }
          save();
          renderTab();
        }),
        slider('X', +t.x.toFixed(3), -3, 3, 0.005, (v) => ((t.x = v), upd())),
        slider('Y', +t.y.toFixed(3), -3, 3, 0.005, (v) => ((t.y = v), upd())),
        slider('Z', +t.z.toFixed(3), -3, 3, 0.005, (v) => ((t.z = v), upd())),
        slider('Rot X', Math.round(t.rx), -180, 180, 1, (v) => ((t.rx = v), upd())),
        slider('Rot Y', Math.round(t.ry), -180, 180, 1, (v) => ((t.ry = v), upd())),
        slider('Rot Z', Math.round(t.rz), -180, 180, 1, (v) => ((t.rz = v), upd())),
        slider('Scale', +t.scale.toFixed(3), 0.01, 10, 0.01, (v) => ((t.scale = v), upd())),
      );
      out.push(sec);
    }
    return out;
  },

  look: () => {
    const l = S.lighting;
    const upd = () => {
      stage.applyLighting(l);
      save();
    };
    const out: Node[] = [
      section(
        'Lighting',
        h('div', { class: 'subhead' }, 'Ambient'),
        color('Colour', l.ambientColor, (v) => ((l.ambientColor = v), upd())),
        slider('Intensity', l.ambientIntensity, 0, 5, 0.05, (v) => ((l.ambientIntensity = v), upd())),
        h('div', { class: 'subhead' }, 'Key light'),
        color('Colour', l.keyColor, (v) => ((l.keyColor = v), upd())),
        slider('Intensity', l.keyIntensity, 0, 10, 0.05, (v) => ((l.keyIntensity = v), upd())),
        slider('Direction', l.keyAzimuth, -180, 180, 1, (v) => ((l.keyAzimuth = v), upd())),
        slider('Height', l.keyElevation, -90, 90, 1, (v) => ((l.keyElevation = v), upd())),
        h('div', { class: 'subhead' }, 'Rim / back light'),
        color('Colour', l.rimColor, (v) => ((l.rimColor = v), upd())),
        slider('Intensity', l.rimIntensity, 0, 10, 0.05, (v) => ((l.rimIntensity = v), upd())),
        slider('Direction', l.rimAzimuth, -180, 180, 1, (v) => ((l.rimAzimuth = v), upd())),
        slider('Height', l.rimElevation, -90, 90, 1, (v) => ((l.rimElevation = v), upd())),
        h('div', { class: 'btns' }, button('Reset lighting', () => {
          S.lighting = defaultLighting();
          stage.applyLighting(S.lighting);
          save();
          renderTab();
        })),
      ),
    ];
    out.push(materialSection());
    return out;
  },

  window: () => {
    const v = S.view;
    const updView = () => {
      stage.applyView(v);
      stage.guides.visible = v.showGuides && uiVisible;
      save();
    };
    return [
      section(
        'Overlay',
        select('Background', [
          { value: 'transparent', label: 'Transparent' },
          { value: 'color', label: 'Solid colour (chroma key)' },
        ], v.background, (x) => ((v.background = x as any), updView(), renderTab())),
        v.background === 'color' && color('Colour', v.bgColor, (x) => ((v.bgColor = x), updView())),
        check('Always on top', v.alwaysOnTop, (x) => {
          v.alwaysOnTop = x;
          windowApi.setAlwaysOnTop(x);
          save();
        }),
        check('Show floor grid while panel is open', v.showGuides, (x) => ((v.showGuides = x), updView())),
        h('div', { class: 'btns' },
          button('Click-through mode', () => setClickThrough(true), '', `Mouse clicks pass through the window. Press ${S.view.hotkeys.clickThrough || 'the click-through hotkey'} to turn off.`),
          button('Hide panel', () => setUiVisible(false)),
        ),
        h('p', { class: 'hint' }, 'In OBS add a "Window Capture" (or "Game Capture" with "Allow Transparency") of FauxVtuber. If transparency is not supported by your capture method, use a solid colour background and a Chroma Key filter.'),
      ),
      section(
        'Camera',
        slider('Field of view', v.fov, 10, 90, 1, (x) => ((v.fov = x), updView())),
        slider('Height', v.camHeight, -1, 3, 0.01, (x) => ((v.camHeight = x), updView())),
        slider('Distance', v.camDistance, 0.5, 15, 0.05, (x) => ((v.camDistance = x), updView())),
      ),
      section(
        'Hotkeys',
        hotkeyRow('Show / hide panel', 'toggleUi', 'Global: works even when another window is focused'),
        hotkeyRow('Click-through', 'clickThrough', 'Global: works even when another window is focused'),
        hotkeyRow('Panel (focused)', 'panel', 'Only while this window is focused'),
        h('p', { class: 'hint' }, 'Click a hotkey, then press the new key combination. Esc cancels, Backspace clears. Global hotkeys need at least one of Ctrl / Alt / Shift / Win unless you use a function key.'),
      ),
      section(
        'Reset',
        h('div', { class: 'btns' },
          button('Reset all settings', () => {
            if (!confirm('Reset all settings? Imported files are kept.')) return;
            localStorage.clear();
            location.reload();
          }, 'danger'),
          button('Delete everything', () => {
            if (!confirm('Delete all settings AND all imported models, animations and props?')) return;
            localStorage.clear();
            indexedDB.deleteDatabase('fauxvtuber');
            setTimeout(() => location.reload(), 300);
          }, 'danger'),
        ),
      ),
    ];
  },
};

// ---------------------------------------------------------------- bindings UI

const BUTTON_NAMES = [
  'A', 'B', 'X', 'Y', 'LB', 'RB', 'LT', 'RT', 'Back', 'Start', 'LS', 'RS',
  'DPad_Up', 'DPad_Down', 'DPad_Left', 'DPad_Right',
  'LS_Up', 'LS_Down', 'LS_Left', 'LS_Right', 'RS_Up', 'RS_Down', 'RS_Left', 'RS_Right',
];

function targetsFor(type: ActionType): Option[] {
  switch (type) {
    case 'base':
    case 'emote':
      return S.animations.map((a) => ({ value: a.id, label: a.name }));
    case 'expression':
      return (avatar?.expressionNames ?? ['happy', 'angry', 'sad', 'relaxed', 'surprised']).map((n) => ({ value: n, label: n }));
    case 'clothing':
      return (avatar?.meshes ?? []).map((m) => ({ value: m.key, label: `${m.category}: ${m.label}` }));
    case 'prop':
      return S.props.map((p) => ({ value: p.id, label: p.name }));
    case 'rotate':
      return [{ value: 'left', label: 'Turn toward screen left' }, { value: 'right', label: 'Turn toward screen right' }];
    case 'transform':
      return [
        { value: 'next', label: 'Next saved transform' },
        { value: 'prev', label: 'Previous saved transform' },
        ...S.transformPresets.map((p) => ({ value: p.id, label: p.name })),
      ];
    default:
      return [];
  }
}

function bindingRow(b: Binding): HTMLElement {
  const inputRows = b.inputs.map((combo, index) => {
    const capturing = capture?.id === b.id && capture.index === index;
    const label = capturing
      ? capture!.buttons.size ? [...capture!.buttons].join(' + ') + ' …' : 'Press…'
      : combo.length ? combo.join(' + ') : 'Unset';
    const key = h('button', {
      class: capturing ? 'bind-key capturing' : 'bind-key',
      title: 'Click, then press a button — or several together for a combo',
      onclick: () => {
        capture = capturing ? null : { id: b.id, index, buttons: new Set(), down: new Set() };
        renderTab();
      },
    }, label);
    const add = selectEl(
      [{ value: '', label: '+' }, ...BUTTON_NAMES.filter((n) => !combo.includes(n)).map((n) => ({ value: n, label: n }))],
      '',
      (v) => {
        if (!v) return;
        b.inputs[index] = sortCombo([...combo, v]);
        capture = null;
        save();
        renderTab();
      },
    );
    add.title = 'Add a button to this combo (all buttons must be held together)';
    add.classList.add('tiny');
    return h('div', { class: 'bind-line' },
      h('span', { class: 'or' }, index ? 'or' : ''),
      key, add,
      button('✕', () => {
        b.inputs.splice(index, 1);
        if (capture?.id === b.id) capture = null;
        save();
        renderTab();
      }, 'small', 'Remove this input'));
  });

  const padSel = selectEl(
    [{ value: '-1', label: 'Any pad' }, ...[0, 1, 2, 3].map((i) => ({ value: String(i), label: `Pad ${i + 1}` }))],
    String(b.pad),
    (v) => ((b.pad = parseInt(v)), save()),
  );
  padSel.classList.add('pad');

  const typeSel = selectEl([
    { value: 'expression', label: 'Expression' },
    { value: 'emote', label: 'Emote / action' },
    { value: 'base', label: 'Swap base animation' },
    { value: 'clothing', label: 'Toggle clothing' },
    { value: 'prop', label: 'Toggle prop' },
    { value: 'clearExpressions', label: 'Clear expressions' },
    { value: 'rotate', label: 'Rotate avatar' },
    { value: 'transform', label: 'Switch transform' },
  ], b.type, (v) => {
    b.type = v as ActionType;
    b.target = targetsFor(b.type)[0]?.value ?? '';
    b.mode = b.type === 'expression' || b.type === 'rotate' ? 'hold' : 'toggle';
    b.weight = b.type === 'rotate' ? 90 : 1;
    save();
    renderTab();
  });

  const targets = targetsFor(b.type);
  const targetSel = targets.length
    ? selectEl(targets, b.target, (v) => ((b.target = v), save()))
    : b.type === 'clearExpressions' ? null : h('span', { class: 'hint' }, 'nothing to choose');

  const modes: Option[] = b.type === 'base'
    ? [{ value: 'set', label: 'Set' }, { value: 'toggle', label: 'Toggle back' }]
    : b.type === 'emote'
      ? [{ value: 'toggle', label: 'Play once' }, { value: 'hold', label: 'Loop while held' }]
      : b.type === 'rotate'
        ? [{ value: 'hold', label: 'Turn while held' }, { value: 'toggle', label: 'Step per press' }]
      : [{ value: 'hold', label: 'Hold' }, { value: 'toggle', label: 'Toggle' }];
  const showMode = ['expression', 'clothing', 'prop', 'base', 'emote', 'rotate'].includes(b.type);
  const modeSel = showMode
    ? selectEl(modes, b.mode === 'hold' && b.type === 'base' ? 'set' : b.mode, (v) => {
      b.mode = v === 'set' ? 'hold' : (v as any);
      if (b.type === 'rotate') b.weight = b.mode === 'hold' ? 90 : 45;
      save();
      if (b.type === 'rotate') renderTab();
    })
    : null;

  return h('div', { class: 'binding' },
    ...inputRows,
    h('div', { class: 'bind-line' },
      button('+ Alternative input', () => {
        b.inputs.push([]);
        capture = { id: b.id, index: b.inputs.length - 1, buttons: new Set(), down: new Set() };
        save();
        renderTab();
      }, 'small', 'Any of the inputs will trigger this binding'),
      h('span', { style: 'flex:1' }),
      padSel,
      button('Delete', () => {
        S.bindings = S.bindings.filter((x) => x.id !== b.id);
        save();
        renderTab();
      }, 'small danger')),
    h('div', { class: 'bind-line' }, typeSel, targetSel, modeSel),
    b.type === 'expression' ? slider('Strength', b.weight, 0.1, 1, 0.05, (v) => ((b.weight = v), save())) : null,
    b.type === 'rotate' && b.mode === 'hold' ? slider('Speed (°/s)', b.weight, 10, 360, 5, (v) => ((b.weight = v), save())) : null,
    b.type === 'rotate' && b.mode !== 'hold' ? slider('Step (°)', b.weight, 5, 180, 5, (v) => ((b.weight = v), save())) : null,
  );
}

// ---------------------------------------------------------------- materials UI

let selectedMaterial = '';

function materialSection(): HTMLElement {
  type Entry = { key: string; label: string; mtoon: boolean; original: MaterialOverride; get: () => MaterialOverride; set: (o: MaterialOverride) => void };
  const entries: Entry[] = [];
  if (avatar && S.modelId) {
    const mid = S.modelId;
    for (const m of avatar.materials) {
      entries.push({
        key: 'avatar:' + m.name,
        label: `Avatar: ${m.label}`,
        mtoon: m.mtoon,
        original: m.original,
        get: () => S.materials[mid]?.[m.name] ?? {},
        set: (o) => {
          (S.materials[mid] ??= {})[m.name] = o;
          avatar!.applyMaterial(m.name, o);
        },
      });
    }
  }
  for (const meta of S.props) {
    const p = props.get(meta.id);
    if (!p) continue;
    const byName = new Map<string, THREE.Material[]>();
    for (const m of p.materials) {
      const n = m.name || '(unnamed)';
      byName.set(n, [...(byName.get(n) ?? []), m]);
    }
    for (const [name, mats] of byName) {
      const original = ((mats[0].userData.fvOriginal ??= readMaterial(mats[0], false)) as MaterialOverride);
      entries.push({
        key: `prop:${meta.id}:${name}`,
        label: `${meta.name}: ${name}`,
        mtoon: false,
        original,
        get: () => meta.materials?.[name] ?? {},
        set: (o) => {
          (meta.materials ??= {})[name] = o;
          for (const m of mats) writeMaterial(m, { ...original, ...o });
        },
      });
    }
  }

  const sec = section('Materials');
  if (!entries.length) {
    sec.append(h('p', { class: 'hint' }, 'Load a model or prop to edit its materials.'));
    return sec;
  }
  if (!entries.some((e) => e.key === selectedMaterial)) selectedMaterial = entries[0].key;
  const e = entries.find((x) => x.key === selectedMaterial)!;
  sec.append(select('Material', entries.map((x) => ({ value: x.key, label: x.label })), selectedMaterial, (v) => {
    selectedMaterial = v;
    renderTab();
  }));

  const cur = { ...e.original, ...e.get() };
  const put = (patch: MaterialOverride) => {
    e.set({ ...e.get(), ...patch });
    save();
  };
  if (cur.color) sec.append(color('Base colour', cur.color, (v) => put({ color: v })));
  if (e.mtoon && cur.shade) sec.append(color('Shade colour', cur.shade, (v) => put({ shade: v })));
  if (cur.emissive) {
    sec.append(color('Emissive', cur.emissive, (v) => put({ emissive: v })));
    sec.append(slider('Emissive strength', cur.emissiveIntensity ?? 1, 0, 5, 0.05, (v) => put({ emissiveIntensity: v })));
  }
  if (e.mtoon) {
    sec.append(
      color('Rim colour', cur.rim ?? '#000000', (v) => put({ rim: v })),
      slider('Rim lighting mix', cur.rimMix ?? 1, 0, 1, 0.01, (v) => put({ rimMix: v })),
      color('Outline colour', cur.outlineColor ?? '#000000', (v) => put({ outlineColor: v })),
      slider('Outline width', cur.outlineWidth ?? 0, 0, 0.02, 0.0005, (v) => put({ outlineWidth: v })),
    );
  } else {
    if (cur.roughness != null) sec.append(slider('Roughness', cur.roughness, 0, 1, 0.01, (v) => put({ roughness: v })));
    if (cur.metalness != null) sec.append(slider('Metalness', cur.metalness, 0, 1, 0.01, (v) => put({ metalness: v })));
  }
  sec.append(h('div', { class: 'btns' }, button('Reset material', () => {
    e.set({ ...e.original });
    // Drop the stored override entirely
    if (e.key.startsWith('avatar:') && S.modelId) delete S.materials[S.modelId]?.[e.key.slice(7)];
    else {
      const [, pid, ...rest] = e.key.split(':');
      delete S.props.find((p) => p.id === pid)?.materials?.[rest.join(':')];
    }
    save();
    renderTab();
  })));
  return sec;
}

// ---------------------------------------------------------------- transform presets UI

function presetSection(): HTMLElement {
  const sec = section('Saved transforms');
  for (const p of S.transformPresets) {
    const name = h('input', { type: 'text', value: p.name, class: 'name-input' });
    name.addEventListener('change', () => {
      p.name = name.value.trim() || p.name;
      save();
    });
    sec.append(h('div', { class: 'bind-line' },
      name,
      button('Apply', () => applyPreset(p.id), 'small'),
      button('Update', () => {
        p.transform = { ...S.avatar };
        save();
        toast(`Updated "${p.name}" to the current transform`);
      }, 'small', 'Overwrite with the current transform'),
      button('✕', () => {
        S.transformPresets = S.transformPresets.filter((x) => x.id !== p.id);
        S.bindings = S.bindings.filter((b) => !(b.type === 'transform' && b.target === p.id));
        save();
        renderTab();
      }, 'small danger', 'Delete'),
    ));
  }
  sec.append(
    h('div', { class: 'btns' }, button('+ Save current transform', () => {
      const p = { id: uid(), name: `Transform ${S.transformPresets.length + 1}`, transform: { ...S.avatar } };
      S.transformPresets.push(p);
      lastPresetId = p.id;
      save();
      renderTab();
    }, 'primary')),
    check('Smooth transitions for gamepad rotation / transform switching', S.view.smoothTransforms, (v) => ((S.view.smoothTransforms = v), save())),
    h('p', { class: 'hint' }, 'Save positions (e.g. "corner", "centre", "big") and switch between them from the Gamepad tab with the "Switch transform" action.'),
  );
  return sec;
}

// ---------------------------------------------------------------- binding profiles UI

function switchProfile(id: string) {
  const prof = S.bindingProfiles.find((p) => p.id === id);
  if (!prof || id === S.activeProfileId) return;
  releaseAllBindings();
  save(); // stores the outgoing profile
  S.activeProfileId = id;
  S.bindings = prof.bindings;
  capture = null;
  save();
  renderTab();
  toast(`Bindings: ${prof.name}`);
}

function addProfile(name: string, bindings: Binding[]) {
  const prof = { id: uid(), name, bindings };
  S.bindingProfiles.push(prof);
  switchProfile(prof.id);
}

function profileSection(): HTMLElement {
  const active = S.bindingProfiles.find((p) => p.id === S.activeProfileId)!;
  const clone = (b: Binding[]) => JSON.parse(JSON.stringify(b)).map((x: Binding) => ({ ...x, id: uid() })) as Binding[];
  return section('Binding profile',
    select('Profile', S.bindingProfiles.map((p) => ({ value: p.id, label: p.name })), S.activeProfileId, switchProfile),
    h('div', { class: 'btns' },
      button('New', () => {
        const name = prompt('Name for the new binding profile (e.g. a game):', 'New profile');
        if (name) addProfile(name.trim(), []);
      }, 'small'),
      button('Duplicate', () => addProfile(`${active.name} copy`, clone(S.bindings)), 'small'),
      button('Rename', () => {
        const name = prompt('Rename profile:', active.name);
        if (name) {
          active.name = name.trim() || active.name;
          save();
          renderTab();
        }
      }, 'small'),
      button('Delete', () => {
        if (S.bindingProfiles.length < 2) return toast('You need at least one profile', true);
        if (!confirm(`Delete the binding profile "${active.name}"?`)) return;
        const rest = S.bindingProfiles.filter((p) => p.id !== active.id);
        releaseAllBindings();
        S.bindingProfiles = rest;
        S.activeProfileId = rest[0].id;
        S.bindings = rest[0].bindings;
        save();
        renderTab();
      }, 'small danger'),
    ),
    h('div', { class: 'btns' },
      button('Export…', () => {
        const data = JSON.stringify({ fauxvtuberBindings: 1, name: active.name, bindings: S.bindings }, null, 2);
        const a = h('a', { href: URL.createObjectURL(new Blob([data], { type: 'application/json' })), download: `${active.name.replace(/[^\w -]+/g, '_')}.bindings.json` });
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 1000);
      }, 'small', 'Save this profile to a .json file'),
      button('Import…', async () => {
        const [f] = await pickFiles('.json', false);
        if (!f) return;
        try {
          const data = JSON.parse(await f.text());
          if (!Array.isArray(data.bindings)) throw new Error('not a FauxVtuber bindings file');
          const bindings = (data.bindings as Binding[]).map((b) => ({ ...b, id: uid(), inputs: Array.isArray(b.inputs) ? b.inputs : b.button ? [[b.button]] : [] }));
          addProfile(String(data.name ?? f.name.replace(/\.bindings\.json$|\.json$/i, '')), bindings);
        } catch (e) {
          toast(`Could not import: ${(e as Error).message}`, true);
        }
      }, 'small', 'Load a profile from a .json file'),
    ),
    h('p', { class: 'hint' }, 'Keep a separate set of bindings for each game and switch here. Profiles are saved automatically; Export/Import lets you back them up or share them.'),
  );
}

// ---------------------------------------------------------------- hotkeys

type HotkeyName = keyof typeof S.view.hotkeys;
let hotkeyCapture: HotkeyName | null = null;

/** "Ctrl+Shift+F9" style string from a key event (null for lone modifiers). */
function comboFromEvent(e: KeyboardEvent): string | null {
  if (['Control', 'Shift', 'Alt', 'Meta', 'OS'].includes(e.key)) return null;
  const key = e.code.replace(/^Key/, '').replace(/^Digit/, '');
  const mods = [e.ctrlKey && 'Ctrl', e.altKey && 'Alt', e.shiftKey && 'Shift', e.metaKey && 'Super'].filter(Boolean);
  return [...mods, key].join('+');
}

async function applyHotkeys() {
  const hk = S.view.hotkeys;
  document.getElementById('footer-hint')!.textContent = hk.panel ? `${hk.panel} hides this panel` : '';
  if (!isTauri()) return;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('set_hotkeys', { bindings: { 'toggle-ui': hk.toggleUi, 'toggle-click-through': hk.clickThrough } });
  } catch (e) {
    toast(`Hotkey problem: ${e}`, true);
  }
}

function hotkeyRow(label: string, key: HotkeyName, title: string): HTMLElement {
  const capturing = hotkeyCapture === key;
  const value = S.view.hotkeys[key];
  const btn = h('button', {
    class: capturing ? 'bind-key capturing' : 'bind-key',
    title,
    onclick: () => {
      hotkeyCapture = capturing ? null : key;
      renderTab();
    },
  }, capturing ? 'Press keys…' : value || 'None');
  return row(label, btn);
}

window.addEventListener('keydown', (e) => {
  if (!hotkeyCapture) return;
  e.preventDefault();
  e.stopPropagation();
  const key = hotkeyCapture;
  if (e.key === 'Escape') {
    hotkeyCapture = null;
  } else if (e.key === 'Backspace' || e.key === 'Delete') {
    S.view.hotkeys[key] = '';
    hotkeyCapture = null;
  } else {
    const combo = comboFromEvent(e);
    if (!combo) return; // wait for a non-modifier key
    const others = (Object.keys(S.view.hotkeys) as HotkeyName[]).filter((k) => k !== key);
    if (others.some((k) => S.view.hotkeys[k] === combo)) {
      toast(`${combo} is already used by another hotkey`, true);
      return;
    }
    S.view.hotkeys[key] = combo;
    hotkeyCapture = null;
  }
  save();
  applyHotkeys();
  renderTab();
}, true);

// ===================================================================== window / UI chrome

function setUiVisible(v: boolean) {
  uiVisible = v;
  document.body.classList.toggle('ui-hidden', !v);
  stage.guides.visible = v && S.view.showGuides;
  if (!v) {
    const keys = [S.view.hotkeys.panel, S.view.hotkeys.toggleUi].filter(Boolean).join(' or ');
    toast(keys ? `Panel hidden — press ${keys} to show it` : 'Panel hidden — hover the top-right corner to show it');
  }
}

function setClickThrough(v: boolean) {
  clickThrough = v;
  windowApi.setClickThrough(v);
  if (v) {
    setUiVisible(false);
    toast(S.view.hotkeys.clickThrough
      ? `Click-through ON — press ${S.view.hotkeys.clickThrough} to turn off`
      : 'Click-through ON — set a click-through hotkey in the Window tab to turn it off');
  } else toast('Click-through OFF');
}

async function startMic() {
  try {
    await lipsync.start(S.lipsync.deviceId);
  } catch (e) {
    S.lipsync.enabled = false;
    save();
    toast(`Microphone unavailable: ${(e as Error).message}`, true);
  }
}

document.getElementById('btn-hide')!.addEventListener('click', () => setUiVisible(false));
document.getElementById('btn-min')!.addEventListener('click', () => windowApi.minimize());
document.getElementById('btn-max')!.addEventListener('click', () => windowApi.toggleMaximize());
document.getElementById('btn-close')!.addEventListener('click', () => windowApi.close());
document.getElementById('grip')!.addEventListener('mousedown', (e) => {
  e.preventDefault();
  windowApi.startResize();
});
document.getElementById('titlebar')!.addEventListener('mousedown', (e) => {
  if ((e.target as HTMLElement).closest('button')) return;
  if (e.button === 0) windowApi.startDrag();
});
document.getElementById('reopen')!.addEventListener('click', () => setUiVisible(true));
window.addEventListener('keydown', (e) => {
  if (hotkeyCapture) return;
  if (S.view.hotkeys.panel && comboFromEvent(e) === S.view.hotkeys.panel) {
    e.preventDefault();
    setUiVisible(!uiVisible);
  }
});
windowApi.onHotkey((name) => {
  if (name === 'toggle-ui') setUiVisible(!uiVisible);
  if (name === 'toggle-click-through') setClickThrough(!clickThrough);
});

// ===================================================================== gaze

const _ray = new THREE.Raycaster();
const _plane = new THREE.Plane();
function computeGaze(a: Avatar): THREE.Vector3 | null {
  const v = S.view;
  const headNode = a.vrm.humanoid.getNormalizedBoneNode('head');
  if (v.gazeMode === 'forward' || !headNode) return null;
  const head = headNode.getWorldPosition(new THREE.Vector3());
  const cam = stage.camera;
  if (v.gazeMode === 'camera') return cam.position.clone();
  if (v.gazeMode === 'fixed') {
    const yaw = THREE.MathUtils.degToRad(v.gazeYaw);
    const pitch = THREE.MathUtils.degToRad(v.gazePitch);
    const dir = new THREE.Vector3(Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), Math.cos(yaw) * Math.cos(pitch));
    dir.applyQuaternion(a.root.getWorldQuaternion(new THREE.Quaternion()));
    return head.addScaledVector(dir, 2);
  }
  // Mouse: project the cursor onto a plane through the head facing the camera,
  // then pull the point toward the viewer so the avatar looks "out" at it.
  const ndc = new THREE.Vector2((cursor.x / window.innerWidth) * 2 - 1, -(cursor.y / window.innerHeight) * 2 + 1);
  _ray.setFromCamera(ndc, cam);
  const toCam = cam.position.clone().sub(head).normalize();
  _plane.setFromNormalAndCoplanarPoint(toCam, head);
  const hit = _ray.ray.intersectPlane(_plane, new THREE.Vector3());
  if (!hit) return cam.position.clone();
  return hit.addScaledVector(toCam, 0.8 * a.root.scale.x);
}

// ===================================================================== main loop

const timer = new THREE.Timer();
function frame(time?: number) {
  timer.update(time);
  const dt = Math.min(timer.getDelta(), 0.1);
  pads.poll();
  if (rotating.size) {
    for (const v of rotating.values()) S.avatar.rotY += v * dt;
    save();
  }
  easeAvatarTransform(dt);
  if (S.view.gazeMode === 'mouse') pollCursor();
  lipsync.update(dt);
  if (avatar) {
    for (const v of VISEMES) avatar.visemes[v] = lipsync.weights[v];
    avatar.gazeTarget = computeGaze(avatar);
    avatar.update(dt);
  }
  for (const p of props.values()) p.update(dt);
  stage.render();
  updateLive();
  requestAnimationFrame(frame);
}

function updateLive() {
  if (liveEls.lastInput) liveEls.lastInput.textContent = lastInput || '—';
  if (liveEls.meter) {
    const pct = (db: number) => `${Math.max(0, Math.min(100, ((db + 90) / 90) * 100))}%`;
    (liveEls.meter.firstChild as HTMLElement).style.width = pct(lipsync.levelDb);
    (liveEls.meter.lastChild as HTMLElement).style.left = pct(S.lipsync.threshold);
  }
  if (liveEls.vowel) {
    const f = lipsync.formants;
    liveEls.vowel.textContent = lipsync.volume > 0.02 && lipsync.vowel
      ? `${lipsync.vowel}${f ? `  (F1 ${Math.round(f[0])}, F2 ${Math.round(f[1])})` : ''}`
      : '—';
  }
  if (liveEls.visemes) {
    for (const bar of liveEls.visemes.querySelectorAll<HTMLElement>('.bar')) {
      bar.style.height = `${Math.round(lipsync.weights[bar.dataset.v as keyof typeof lipsync.weights] * 100)}%`;
    }
  }
}

// ===================================================================== boot

async function boot() {
  stage.applyView(S.view);
  stage.applyLighting(S.lighting);
  if (S.view.alwaysOnTop) windowApi.setAlwaysOnTop(true);
  applyHotkeys();

  pads.on(onPad);
  pads.onConnectionChange = () => activeTab === 'gamepad' && renderTab();
  await pads.init();

  renderTab();
  requestAnimationFrame(frame);

  for (const meta of S.props) {
    try {
      await loadProp(meta);
    } catch (e) {
      console.error(e);
    }
  }
  if (S.modelId) {
    try {
      await loadModel(S.modelId);
    } catch (e) {
      toast(`Could not load saved model: ${(e as Error).message}`, true);
    }
  }
  if (S.lipsync.enabled) await startMic();
  renderTab();
  document.body.classList.toggle('empty', !avatar);
}

boot();

// Keep the "empty" welcome state in sync.
setInterval(() => document.body.classList.toggle('empty', !avatar), 500);
