// Imported prop models (GLB / glTF / FBX / OBJ / VRM), optionally attached to
// an avatar bone.

import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { FBXLoader } from 'three/examples/jsm/loaders/FBXLoader.js';
import { OBJLoader } from 'three/examples/jsm/loaders/OBJLoader.js';
import type { PropMeta } from './settings';

export const PROP_EXTENSIONS = ['.glb', '.gltf', '.fbx', '.obj', '.vrm'];

export class Prop {
  readonly holder = new THREE.Group(); // user transform
  mixer: THREE.AnimationMixer | null = null;
  materials: THREE.Material[] = [];

  constructor(
    public meta: PropMeta,
    model: THREE.Object3D,
    animations: THREE.AnimationClip[],
  ) {
    // Normalise so the largest dimension is ~0.5 m at scale 1, centred on its base.
    const box = new THREE.Box3().setFromObject(model);
    const size = box.getSize(new THREE.Vector3());
    const maxDim = Math.max(size.x, size.y, size.z) || 1;
    const norm = new THREE.Group();
    norm.scale.setScalar(0.5 / maxDim);
    const center = box.getCenter(new THREE.Vector3());
    model.position.sub(new THREE.Vector3(center.x, box.min.y, center.z));
    norm.add(model);
    this.holder.add(norm);
    this.holder.name = `prop:${meta.id}`;

    model.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh) return;
      mesh.frustumCulled = false;
      for (const m of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
        if (!this.materials.includes(m)) this.materials.push(m);
      }
    });

    if (animations.length) {
      this.mixer = new THREE.AnimationMixer(model);
      this.mixer.clipAction(animations[0]).play();
    }
    this.applyTransform();
  }

  static async load(meta: PropMeta, data: ArrayBuffer): Promise<Prop> {
    const ext = meta.ext.toLowerCase();
    if (ext === '.fbx') {
      const obj = new FBXLoader().parse(data, '');
      return new Prop(meta, obj, obj.animations);
    }
    if (ext === '.obj') {
      const obj = new OBJLoader().parse(new TextDecoder().decode(data));
      return new Prop(meta, obj, []);
    }
    const gltf = await new GLTFLoader().parseAsync(data, '');
    return new Prop(meta, gltf.scene, gltf.animations);
  }

  applyTransform() {
    const t = this.meta.transform;
    const d = THREE.MathUtils.degToRad;
    this.holder.position.set(t.x, t.y, t.z);
    this.holder.rotation.set(d(t.rx), d(t.ry), d(t.rz));
    this.holder.scale.setScalar(t.scale);
    this.holder.visible = this.meta.visible;
  }

  update(dt: number) {
    this.mixer?.update(dt);
  }

  dispose() {
    this.holder.removeFromParent();
    this.holder.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh) return;
      mesh.geometry?.dispose();
    });
    for (const m of this.materials) m.dispose();
  }
}
