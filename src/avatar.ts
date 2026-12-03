// VRM avatar: loading, animation mixing, expressions, lip sync, clothing and
// material editing.

import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { VRM, VRMLoaderPlugin, VRMUtils, MToonMaterial } from '@pixiv/three-vrm';
import { VISEMES, type Viseme } from './lipsync';
import type { MaterialOverride } from './settings';

export interface MeshEntry {
  key: string;
  label: string;
  category: string;
  object: THREE.Object3D;
}

export interface MaterialEntry {
  name: string;
  label: string;
  mtoon: boolean;
  materials: THREE.Material[];
  original: MaterialOverride;
}

const EXPRESSION_BLOCKLIST = new Set<string>([
  ...VISEMES,
  'blink',
  'blinkLeft',
  'blinkRight',
  'lookUp',
  'lookDown',
  'lookLeft',
  'lookRight',
]);

function cleanName(raw: string): string {
  return raw
    .replace(/\s*\(Instance\)/gi, '')
    .replace(/^N\d+_\d+_\d+_/, '')
    .replace(/_(CLOTH|SKIN|HAIR|FACE|EYE|EYELINE|BROW|EYEIRIS|EYEHIGHLIGHT|EYEWHITE)$/i, '')
    .replace(/_/g, ' ')
    .trim();
}

function categoryOf(raw: string): string {
  const m = raw.toUpperCase();
  if (m.includes('CLOTH') || /TOPS|BOTTOMS|SHOES|ONEPIECE|ACCESSORY|ACCE/i.test(raw)) return 'Clothing';
  if (m.includes('HAIR')) return 'Hair';
  if (m.includes('FACE') || m.includes('EYE') || m.includes('BROW')) return 'Face';
  if (m.includes('SKIN') || m.includes('BODY')) return 'Body';
  return 'Other';
}

const hex = (c: THREE.Color) => '#' + c.getHexString();

export class Avatar {
  readonly root = new THREE.Group(); // user transform (move / rotate / scale)
  vrm: VRM;
  mixer: THREE.AnimationMixer;
  meshes: MeshEntry[] = [];
  materials: MaterialEntry[] = [];
  expressionNames: string[] = [];

  private clips = new Map<string, THREE.AnimationClip>();
  private baseId: string | null = null;
  private baseAction: THREE.AnimationAction | null = null;
  private emoteAction: THREE.AnimationAction | null = null;
  private exprTarget = new Map<string, number>();
  private exprCurrent = new Map<string, number>();
  private time = 0;
  private blinkTimer = 2;
  private blinkPhase = -1;

  idleMotion = true;
  autoBlink = true;
  visemes: Record<Viseme, number> = { aa: 0, ih: 0, ou: 0, ee: 0, oh: 0 };

  private constructor(vrm: VRM) {
    this.vrm = vrm;
    this.root.add(vrm.scene);
    this.mixer = new THREE.AnimationMixer(vrm.scene);
    this.mixer.addEventListener('finished', (e) => {
      if (e.action === this.emoteAction) this.endEmote();
    });
    this.indexMeshes();
    this.indexMaterials();
    this.expressionNames = (vrm.expressionManager?.expressions ?? [])
      .map((e) => e.expressionName)
      .filter((n) => !EXPRESSION_BLOCKLIST.has(n));
  }

  static async load(data: ArrayBuffer): Promise<Avatar> {
    const loader = new GLTFLoader();
    loader.register((p) => new VRMLoaderPlugin(p));
    const gltf = await loader.parseAsync(data, '');
    const vrm = gltf.userData.vrm as VRM | undefined;
    if (!vrm) throw new Error('This file is not a VRM model.');
    VRMUtils.removeUnnecessaryVertices(gltf.scene);
    VRMUtils.combineSkeletons(gltf.scene);
    VRMUtils.rotateVRM0(vrm);
    vrm.scene.traverse((o) => {
      o.frustumCulled = false;
    });
    return new Avatar(vrm);
  }

  dispose() {
    this.mixer.stopAllAction();
    this.root.removeFromParent();
    VRMUtils.deepDispose(this.vrm.scene);
  }

  // ------------------------------------------------------------ clothing

  private indexMeshes() {
    const used = new Map<string, number>();
    this.vrm.scene.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh) return;
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      const raw = mats[0]?.name || mesh.name || 'Mesh';
      const base = `${mesh.name}|${raw}`;
      const n = used.get(base) ?? 0;
      used.set(base, n + 1);
      this.meshes.push({
        key: n ? `${base}#${n}` : base,
        label: cleanName(raw) || mesh.name,
        category: categoryOf(raw + ' ' + mesh.name),
        object: mesh,
      });
    });
    const order = ['Clothing', 'Hair', 'Other', 'Body', 'Face'];
    this.meshes.sort((a, b) => order.indexOf(a.category) - order.indexOf(b.category));
  }

  setMeshVisible(key: string, visible: boolean) {
    const m = this.meshes.find((m) => m.key === key);
    if (m) m.object.visible = visible;
  }

  isMeshVisible(key: string) {
    return this.meshes.find((m) => m.key === key)?.object.visible ?? false;
  }

  // ------------------------------------------------------------ materials

  private indexMaterials() {
    const byName = new Map<string, THREE.Material[]>();
    this.vrm.scene.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh) return;
      for (const m of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
        const name = m.name || '(unnamed)';
        const list = byName.get(name) ?? [];
        if (!list.includes(m)) list.push(m);
        byName.set(name, list);
      }
    });
    for (const [name, mats] of byName) {
      const main = mats.find((m) => !(m as MToonMaterial).isOutline) ?? mats[0];
      const mtoon = (main as MToonMaterial).isMToonMaterial === true;
      this.materials.push({
        name,
        label: cleanName(name) || name,
        mtoon,
        materials: mats,
        original: readMaterial(main, mtoon),
      });
    }
    this.materials.sort((a, b) => a.label.localeCompare(b.label));
  }

  applyMaterial(name: string, o: MaterialOverride) {
    const entry = this.materials.find((m) => m.name === name);
    if (!entry) return;
    const v = { ...entry.original, ...o };
    for (const m of entry.materials) writeMaterial(m, v);
  }

  // ------------------------------------------------------------ animation

  setClip(id: string, clip: THREE.AnimationClip) {
    this.clips.set(id, clip);
    if (this.baseId === id) this.setBase(id);
  }

  removeClip(id: string) {
    const clip = this.clips.get(id);
    if (!clip) return;
    if (this.baseId === id) this.setBase(null);
    this.mixer.uncacheClip(clip);
    this.clips.delete(id);
  }

  hasClip(id: string) {
    return this.clips.has(id);
  }

  get currentBase() {
    return this.baseId;
  }

  setBase(id: string | null, fade = 0.35) {
    this.baseId = id;
    const clip = id ? this.clips.get(id) : undefined;
    const next = clip ? this.mixer.clipAction(clip) : null;
    if (next === this.baseAction && next?.isRunning()) return;
    const prev = this.baseAction;
    this.baseAction = next;
    if (this.emoteAction) return; // the emote fades into the new base when done
    if (next) {
      next.reset().setLoop(THREE.LoopRepeat, Infinity).setEffectiveWeight(1).play();
      if (prev && prev !== next) prev.crossFadeTo(next, fade, false);
      else next.fadeIn(fade);
    } else {
      prev?.fadeOut(fade);
    }
  }

  playEmote(id: string) {
    const clip = this.clips.get(id);
    if (!clip) return;
    const action = this.mixer.clipAction(clip);
    if (action === this.baseAction) return;
    const from = this.emoteAction ?? this.baseAction;
    action.reset().setLoop(THREE.LoopOnce, 1);
    action.clampWhenFinished = true;
    action.setEffectiveWeight(1).play();
    if (from && from !== action) from.crossFadeTo(action, 0.25, false);
    this.emoteAction = action;
  }

  private endEmote() {
    const emote = this.emoteAction;
    this.emoteAction = null;
    if (!emote) return;
    const base = this.baseAction;
    if (base) {
      base.reset().setLoop(THREE.LoopRepeat, Infinity).setEffectiveWeight(1).play();
      emote.crossFadeTo(base, 0.35, false);
    } else {
      emote.fadeOut(0.35);
    }
  }

  private get animating() {
    return this.anyRunning();
  }

  private anyRunning() {
    for (const clip of this.clips.values()) {
      const a = this.mixer.existingAction(clip);
      if (a && a.isRunning() && a.getEffectiveWeight() > 0) return true;
    }
    return false;
  }

  // ------------------------------------------------------------ expressions

  setExpression(name: string, weight: number) {
    if (weight <= 0) this.exprTarget.delete(name);
    else this.exprTarget.set(name, weight);
  }

  getExpression(name: string) {
    return this.exprTarget.get(name) ?? 0;
  }

  clearExpressions() {
    this.exprTarget.clear();
  }

  // ------------------------------------------------------------ per-frame

  update(dt: number, lookTarget: THREE.Object3D | null) {
    this.time += dt;
    const vrm = this.vrm;
    const h = vrm.humanoid;

    // Without a clip playing the normalized pose would stay in T-pose, so
    // reset and lay a simple procedural idle on top.
    const animating = this.animating;
    if (!animating) {
      h.resetNormalizedPose();
      this.proceduralIdle();
    }
    this.mixer.update(dt);

    // Expressions (smoothed)
    const em = vrm.expressionManager;
    if (em) {
      const names = new Set([...this.exprTarget.keys(), ...this.exprCurrent.keys()]);
      const k = 1 - Math.exp(-12 * dt);
      for (const n of names) {
        const cur = this.exprCurrent.get(n) ?? 0;
        const next = cur + ((this.exprTarget.get(n) ?? 0) - cur) * k;
        if (next < 0.001 && !this.exprTarget.has(n)) {
          this.exprCurrent.delete(n);
          em.setValue(n, 0);
        } else {
          this.exprCurrent.set(n, next);
          em.setValue(n, next);
        }
      }
      for (const v of VISEMES) em.setValue(v, this.visemes[v]);
      em.setValue('blink', this.autoBlink ? this.blink(dt) : 0);
    }

    if (vrm.lookAt) {
      vrm.lookAt.target = lookTarget ?? undefined;
      if (!lookTarget) {
        vrm.lookAt.yaw = 0;
        vrm.lookAt.pitch = 0;
      }
    }

    vrm.update(dt);
  }

  private blink(dt: number): number {
    if (this.blinkPhase < 0) {
      this.blinkTimer -= dt;
      if (this.blinkTimer <= 0) this.blinkPhase = 0;
      return 0;
    }
    this.blinkPhase += dt;
    const dur = 0.16;
    if (this.blinkPhase >= dur) {
      this.blinkPhase = -1;
      this.blinkTimer = 1.5 + Math.random() * 4;
      if (Math.random() < 0.12) this.blinkTimer = 0.18; // occasional double blink
      return 0;
    }
    return Math.sin((this.blinkPhase / dur) * Math.PI);
  }

  private proceduralIdle() {
    const h = this.vrm.humanoid;
    const t = this.time;
    const amt = this.idleMotion ? 1 : 0;
    const breathe = Math.sin(t * 1.6) * amt;
    const sway = Math.sin(t * 0.55) * amt;
    const rot = (bone: Parameters<typeof h.getNormalizedBoneNode>[0], x: number, y: number, z: number) => {
      const n = h.getNormalizedBoneNode(bone);
      if (n) n.rotation.set(x, y, z);
    };
    // Relaxed A-pose arms
    rot('leftUpperArm', 0, 0, -1.2 + breathe * 0.02);
    rot('rightUpperArm', 0, 0, 1.2 - breathe * 0.02);
    rot('leftLowerArm', 0, -0.25, 0);
    rot('rightLowerArm', 0, 0.25, 0);
    rot('leftHand', 0, 0, -0.1);
    rot('rightHand', 0, 0, 0.1);
    // Breathing and gentle sway
    rot('spine', breathe * 0.015, 0, sway * 0.02);
    rot('chest', breathe * 0.02, 0, 0);
    rot('neck', 0, sway * 0.04, 0);
    rot('head', Math.sin(t * 0.8) * 0.02 * amt, sway * 0.05, Math.sin(t * 0.37) * 0.03 * amt);
    const hips = h.getNormalizedBoneNode('hips');
    if (hips) hips.position.y += breathe * 0.002;
  }
}

export function readMaterial(m: THREE.Material, mtoon: boolean): MaterialOverride {
  if (mtoon) {
    const t = m as MToonMaterial;
    return {
      color: hex(t.color),
      shade: hex(t.shadeColorFactor),
      emissive: hex(t.emissive),
      emissiveIntensity: t.emissiveIntensity,
      rim: hex(t.parametricRimColorFactor),
      rimMix: t.rimLightingMixFactor,
      outlineColor: hex(t.outlineColorFactor),
      outlineWidth: t.outlineWidthFactor,
    };
  }
  const s = m as THREE.MeshStandardMaterial;
  const o: MaterialOverride = {};
  if (s.color) o.color = hex(s.color);
  if (s.emissive) {
    o.emissive = hex(s.emissive);
    o.emissiveIntensity = s.emissiveIntensity ?? 1;
  }
  if (typeof s.roughness === 'number') o.roughness = s.roughness;
  if (typeof s.metalness === 'number') o.metalness = s.metalness;
  return o;
}

export function writeMaterial(m: THREE.Material, v: MaterialOverride) {
  const t = m as MToonMaterial;
  if (t.isMToonMaterial) {
    if (v.color) t.color.set(v.color);
    if (v.shade) t.shadeColorFactor.set(v.shade);
    if (v.emissive) t.emissive.set(v.emissive);
    if (v.emissiveIntensity != null) t.emissiveIntensity = v.emissiveIntensity;
    if (v.rim) t.parametricRimColorFactor.set(v.rim);
    if (v.rimMix != null) t.rimLightingMixFactor = v.rimMix;
    if (v.outlineColor) t.outlineColorFactor.set(v.outlineColor);
    if (v.outlineWidth != null) t.outlineWidthFactor = v.outlineWidth;
    return;
  }
  const s = m as THREE.MeshStandardMaterial;
  if (v.color && s.color) s.color.set(v.color);
  if (v.emissive && s.emissive) s.emissive.set(v.emissive);
  if (v.emissiveIntensity != null && 'emissiveIntensity' in s) s.emissiveIntensity = v.emissiveIntensity;
  if (v.roughness != null && 'roughness' in s) s.roughness = v.roughness;
  if (v.metalness != null && 'metalness' in s) s.metalness = v.metalness;
}
