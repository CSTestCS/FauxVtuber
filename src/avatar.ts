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
  private playing: THREE.AnimationAction | null = null;
  private heldLoops: string[] = [];
  private onceId: string | null = null;
  private onceRestart = false;
  private exprTarget = new Map<string, number>();
  private exprCurrent = new Map<string, number>();
  private time = 0;
  private blinkTimer = 2;
  private blinkPhase = -1;

  idleMotion = true;
  autoBlink = true;
  visemes: Record<Viseme, number> = { aa: 0, ih: 0, ou: 0, ee: 0, oh: 0 };

  /** Where the avatar is looking (world space), or null for straight ahead. */
  gazeTarget: THREE.Vector3 | null = null;
  eyesFollow = true;
  headFollow = false;
  headAmount = 0.6;
  private gazeObj = new THREE.Object3D();
  private headYaw = 0;
  private headPitch = 0;
  private headBase = new Map<THREE.Object3D, THREE.Quaternion>();

  // Ambient drift: small glances of the eyes and slow wandering of the head.
  drift = false;
  driftAmount = 0.5;
  private driftEye = { yaw: 0, pitch: 0, tYaw: 0, tPitch: 0, next: 1 };
  private driftHead = { yaw: 0, pitch: 0, tYaw: 0, tPitch: 0, next: 2 };

  // Spring bone radii are stored in absolute units by three-vrm and do not
  // follow the model's scale, so we rescale them whenever the avatar resizes.
  private springScale = 1;
  private springOrig = new Map<object, number>();

  private constructor(vrm: VRM) {
    this.vrm = vrm;
    this.root.add(vrm.scene);
    this.mixer = new THREE.AnimationMixer(vrm.scene);
    this.mixer.addEventListener('finished', (e) => this.onceFinished(e.action));
    this.indexMeshes();
    this.indexMaterials();
    const sbm = vrm.springBoneManager;
    if (sbm) {
      for (const c of sbm.colliders) this.springOrig.set(c.shape, (c.shape as any).radius ?? 0);
      for (const j of sbm.joints) this.springOrig.set(j.settings, j.settings.hitRadius);
    }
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

  // Playback priority: a play-once emote > the most recent held loop > the base
  // loop. Lower-priority requests made while a once-emote plays wait for it to
  // finish instead of interrupting it.

  setClip(id: string, clip: THREE.AnimationClip) {
    this.clips.set(id, clip);
    if (this.baseId === id || this.heldLoops.includes(id)) {
      // Clip was reloaded (e.g. "in place" toggled): force a restart.
      if (this.playing && this.playing.getClip() !== clip) this.playing = null;
      this.refresh(0.2);
    }
  }

  removeClip(id: string) {
    const clip = this.clips.get(id);
    if (!clip) return;
    if (this.baseId === id) this.baseId = null;
    this.heldLoops = this.heldLoops.filter((h) => h !== id);
    if (this.onceId === id) this.onceId = null;
    this.refresh(0.2);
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
    this.refresh(fade);
  }

  /**
   * Play an animation over the base. loop=false plays it once (highest
   * priority, never interrupted by loops); loop=true repeats it until
   * stopEmote() is called (e.g. while a button is held).
   */
  playEmote(id: string, loop = false) {
    if (!this.clips.has(id)) return;
    if (loop) {
      this.heldLoops = this.heldLoops.filter((h) => h !== id);
      this.heldLoops.push(id);
      this.refresh(0.25);
    } else {
      this.onceId = id;
      this.onceRestart = true;
      this.refresh(0.25);
    }
  }

  /** Stop a looping emote; playback falls back to the next-highest request. */
  stopEmote(id: string) {
    if (!this.heldLoops.includes(id)) return;
    this.heldLoops = this.heldLoops.filter((h) => h !== id);
    this.refresh(0.3);
  }

  private onceFinished(action: THREE.AnimationAction) {
    if (action !== this.playing || !this.onceId) return;
    this.onceId = null;
    this.refresh(0.35);
  }

  private refresh(fade: number) {
    let wantId: string | null = null;
    let loop = true;
    if (this.onceId && this.clips.has(this.onceId)) {
      wantId = this.onceId;
      loop = false;
    } else {
      const held = [...this.heldLoops].reverse().find((h) => this.clips.has(h));
      wantId = held ?? (this.baseId && this.clips.has(this.baseId) ? this.baseId : null);
    }
    const want = wantId ? this.mixer.clipAction(this.clips.get(wantId)!) : null;
    const restart = !loop && this.onceRestart;
    this.onceRestart = false;
    const prev = this.playing;
    if (want === prev && !restart && (want?.isRunning() ?? true)) {
      if (want) want.setLoop(loop ? THREE.LoopRepeat : THREE.LoopOnce, loop ? Infinity : 1);
      return;
    }
    this.playing = want;
    if (want) {
      want.reset();
      want.setLoop(loop ? THREE.LoopRepeat : THREE.LoopOnce, loop ? Infinity : 1);
      want.clampWhenFinished = !loop;
      want.setEffectiveWeight(1).play();
      if (prev && prev !== want) prev.crossFadeTo(want, fade, false);
      else if (!prev) want.fadeIn(fade);
    } else {
      prev?.fadeOut(fade);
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

  private syncSpringScale() {
    const sbm = this.vrm.springBoneManager;
    if (!sbm) return;
    this.root.updateWorldMatrix(true, false);
    const s = new THREE.Vector3().setFromMatrixScale(this.root.matrixWorld).x;
    if (Math.abs(s - this.springScale) < 1e-4) return;
    this.springScale = s;
    for (const c of sbm.colliders) {
      const orig = this.springOrig.get(c.shape);
      if (orig != null) (c.shape as any).radius = orig * s;
    }
    for (const j of sbm.joints) {
      const orig = this.springOrig.get(j.settings);
      if (orig != null) j.settings.hitRadius = orig * s;
    }
  }

  private updateDrift(dt: number) {
    const a = this.drift ? this.driftAmount : 0;
    const e = this.driftEye;
    const hd = this.driftHead;
    e.next -= dt;
    hd.next -= dt;
    if (e.next <= 0) {
      // Saccade: glance somewhere nearby, often returning to the main target.
      const back = Math.random() < 0.35;
      e.tYaw = back ? 0 : (Math.random() * 2 - 1) * 35 * a;
      e.tPitch = back ? 0 : (Math.random() * 2 - 1) * 18 * a;
      e.next = 0.6 + Math.random() * 2.8;
    }
    if (hd.next <= 0) {
      hd.tYaw = (Math.random() * 2 - 1) * 18 * a;
      hd.tPitch = (Math.random() * 2 - 1) * 8 * a;
      hd.next = 2.5 + Math.random() * 4;
    }
    if (!a) {
      e.tYaw = e.tPitch = hd.tYaw = hd.tPitch = 0;
    }
    const ke = 1 - Math.exp(-25 * dt); // eyes move quickly
    const kh = 1 - Math.exp(-1.3 * dt); // head moves lazily
    e.yaw += (e.tYaw - e.yaw) * ke;
    e.pitch += (e.tPitch - e.pitch) * ke;
    hd.yaw += (hd.tYaw - hd.yaw) * kh;
    hd.pitch += (hd.tPitch - hd.pitch) * kh;
  }

  /** Turns neck and head toward the gaze target, layered on top of the animation. */
  private applyHeadFollow(dt: number) {
    const h = this.vrm.humanoid;
    const neck = h.getNormalizedBoneNode('neck');
    const head = h.getNormalizedBoneNode('head');
    let yaw = 0;
    let pitch = 0;
    if (this.headFollow && this.gazeTarget && head) {
      const local = this.root.worldToLocal(this.gazeTarget.clone());
      const headPos = this.root.worldToLocal(head.getWorldPosition(new THREE.Vector3()));
      const d = local.sub(headPos);
      const lim = THREE.MathUtils.degToRad;
      yaw = THREE.MathUtils.clamp(Math.atan2(d.x, d.z), -lim(55), lim(55)) * this.headAmount;
      pitch = THREE.MathUtils.clamp(Math.atan2(d.y, Math.hypot(d.x, d.z)), -lim(30), lim(30)) * this.headAmount;
      if (d.z < 0) yaw = 0; // target behind the avatar
    }
    const k = 1 - Math.exp(-8 * dt);
    this.headYaw += (yaw - this.headYaw) * k;
    this.headPitch += (pitch - this.headPitch) * k;
    const flip = this.vrm.meta?.metaVersion === '0' ? -1 : 1;
    const e = new THREE.Euler();
    const q = new THREE.Quaternion();
    const d2r = THREE.MathUtils.degToRad;
    const totalYaw = this.headYaw + d2r(this.driftHead.yaw);
    const totalPitch = this.headPitch + d2r(this.driftHead.pitch);
    if (Math.abs(totalYaw) < 1e-5 && Math.abs(totalPitch) < 1e-5) return;
    for (const [node, share] of [[neck, 0.4], [head, 0.6]] as const) {
      if (!node) continue;
      this.headBase.set(node, node.quaternion.clone());
      e.set(-totalPitch * share * flip, totalYaw * share, 0, 'YXZ');
      node.quaternion.multiply(q.setFromEuler(e));
    }
  }

  update(dt: number) {
    this.time += dt;
    const vrm = this.vrm;
    const h = vrm.humanoid;
    this.syncSpringScale();

    // Undo last frame's head-follow offset in case the clip doesn't key these bones.
    for (const [node, q] of this.headBase) node.quaternion.copy(q);
    this.headBase.clear();

    // Without a clip playing the normalized pose would stay in T-pose, so
    // reset and lay a simple procedural idle on top.
    const animating = this.animating;
    if (!animating) {
      h.resetNormalizedPose();
      this.proceduralIdle();
    }
    this.mixer.update(dt);
    this.updateDrift(dt);
    this.applyHeadFollow(dt);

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
      const de = this.driftEye;
      const headNode = h.getNormalizedBoneNode('head');
      if (this.eyesFollow && this.gazeTarget && headNode) {
        // Offset the target around the head by the drift glance angles.
        const headL = this.root.worldToLocal(headNode.getWorldPosition(new THREE.Vector3()));
        const d = this.root.worldToLocal(this.gazeTarget.clone()).sub(headL);
        const len = d.length() || 1;
        const d2r = THREE.MathUtils.degToRad;
        const yaw = Math.atan2(d.x, d.z) + d2r(de.yaw);
        const pitch = Math.atan2(d.y, Math.hypot(d.x, d.z)) + d2r(de.pitch);
        d.set(Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), Math.cos(yaw) * Math.cos(pitch)).multiplyScalar(len);
        this.gazeObj.position.copy(this.root.localToWorld(headL.add(d)));
        vrm.lookAt.target = this.gazeObj;
      } else {
        // Straight ahead (plus any drift). VRMLookAt yaw/pitch are in degrees.
        vrm.lookAt.target = undefined;
        vrm.lookAt.yaw = de.yaw;
        vrm.lookAt.pitch = de.pitch;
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
