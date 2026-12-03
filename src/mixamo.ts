// Retargets Mixamo FBX animations (and loads .vrma) onto a VRM humanoid.
// Based on the approach used in the official three-vrm examples.

import * as THREE from 'three';
import { FBXLoader } from 'three/examples/jsm/loaders/FBXLoader.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import type { VRM, VRMHumanBoneName } from '@pixiv/three-vrm';
import { VRMAnimationLoaderPlugin, createVRMAnimationClip } from '@pixiv/three-vrm-animation';

const rigMap: Record<string, VRMHumanBoneName> = {
  mixamorigHips: 'hips',
  mixamorigSpine: 'spine',
  mixamorigSpine1: 'chest',
  mixamorigSpine2: 'upperChest',
  mixamorigNeck: 'neck',
  mixamorigHead: 'head',
  mixamorigLeftShoulder: 'leftShoulder',
  mixamorigLeftArm: 'leftUpperArm',
  mixamorigLeftForeArm: 'leftLowerArm',
  mixamorigLeftHand: 'leftHand',
  mixamorigLeftHandThumb1: 'leftThumbMetacarpal',
  mixamorigLeftHandThumb2: 'leftThumbProximal',
  mixamorigLeftHandThumb3: 'leftThumbDistal',
  mixamorigLeftHandIndex1: 'leftIndexProximal',
  mixamorigLeftHandIndex2: 'leftIndexIntermediate',
  mixamorigLeftHandIndex3: 'leftIndexDistal',
  mixamorigLeftHandMiddle1: 'leftMiddleProximal',
  mixamorigLeftHandMiddle2: 'leftMiddleIntermediate',
  mixamorigLeftHandMiddle3: 'leftMiddleDistal',
  mixamorigLeftHandRing1: 'leftRingProximal',
  mixamorigLeftHandRing2: 'leftRingIntermediate',
  mixamorigLeftHandRing3: 'leftRingDistal',
  mixamorigLeftHandPinky1: 'leftLittleProximal',
  mixamorigLeftHandPinky2: 'leftLittleIntermediate',
  mixamorigLeftHandPinky3: 'leftLittleDistal',
  mixamorigRightShoulder: 'rightShoulder',
  mixamorigRightArm: 'rightUpperArm',
  mixamorigRightForeArm: 'rightLowerArm',
  mixamorigRightHand: 'rightHand',
  mixamorigRightHandPinky1: 'rightLittleProximal',
  mixamorigRightHandPinky2: 'rightLittleIntermediate',
  mixamorigRightHandPinky3: 'rightLittleDistal',
  mixamorigRightHandRing1: 'rightRingProximal',
  mixamorigRightHandRing2: 'rightRingIntermediate',
  mixamorigRightHandRing3: 'rightRingDistal',
  mixamorigRightHandMiddle1: 'rightMiddleProximal',
  mixamorigRightHandMiddle2: 'rightMiddleIntermediate',
  mixamorigRightHandMiddle3: 'rightMiddleDistal',
  mixamorigRightHandIndex1: 'rightIndexProximal',
  mixamorigRightHandIndex2: 'rightIndexIntermediate',
  mixamorigRightHandIndex3: 'rightIndexDistal',
  mixamorigRightHandThumb1: 'rightThumbMetacarpal',
  mixamorigRightHandThumb2: 'rightThumbProximal',
  mixamorigRightHandThumb3: 'rightThumbDistal',
  mixamorigLeftUpLeg: 'leftUpperLeg',
  mixamorigLeftLeg: 'leftLowerLeg',
  mixamorigLeftFoot: 'leftFoot',
  mixamorigLeftToeBase: 'leftToes',
  mixamorigRightUpLeg: 'rightUpperLeg',
  mixamorigRightLeg: 'rightLowerLeg',
  mixamorigRightFoot: 'rightFoot',
  mixamorigRightToeBase: 'rightToes',
};

/** Mixamo exports sometimes prefix bones ("mixamorig1:Hips", "mixamorig:Hips"). */
function canonical(name: string): string {
  return name.replace(/^mixamorig\d*:?/, 'mixamorig');
}

export async function loadAnimationClip(
  data: ArrayBuffer,
  fileName: string,
  vrm: VRM,
  inPlace: boolean,
): Promise<THREE.AnimationClip> {
  if (fileName.toLowerCase().endsWith('.vrma')) {
    const loader = new GLTFLoader();
    loader.register((p) => new VRMAnimationLoaderPlugin(p));
    const gltf = await loader.parseAsync(data, '');
    const anim = gltf.userData.vrmAnimations?.[0];
    if (!anim) throw new Error('No VRM animation found in file');
    const clip = createVRMAnimationClip(anim, vrm);
    if (inPlace) stripRootMotion(clip, vrm);
    return clip;
  }

  const asset = new FBXLoader().parse(data, '');
  const src = asset.animations.find((a) => a.name === 'mixamo.com') ?? asset.animations[0];
  if (!src) throw new Error('No animation found in FBX');

  const nodes = new Map<string, THREE.Object3D>();
  // Some exports contain duplicate node names; the first (outermost) one is the
  // one the animation tracks bind to.
  asset.traverse((o) => {
    const n = canonical(o.name);
    if (!nodes.has(n)) nodes.set(n, o);
  });
  const hipsNode = nodes.get('mixamorigHips');
  if (!hipsNode) throw new Error('Not a Mixamo rig (mixamorigHips not found)');

  asset.updateMatrixWorld(true);
  const hipsTrack = src.tracks.find((t) => canonical(t.name) === 'mixamorigHips.position');
  const motionHipsHeight = Math.abs(hipsNode.position.y) > 1e-3 ? hipsNode.position.y : (hipsTrack?.values[1] ?? 1);
  const vrmHipsHeight = vrm.humanoid.normalizedRestPose.hips?.position?.[1] ?? 1;
  const hipsScale = vrmHipsHeight / motionHipsHeight;
  const isV0 = vrm.meta?.metaVersion === '0';

  const restRotInv = new THREE.Quaternion();
  const parentRestWorld = new THREE.Quaternion();
  const q = new THREE.Quaternion();
  const tracks: THREE.KeyframeTrack[] = [];

  for (const track of src.tracks) {
    const dot = track.name.lastIndexOf('.');
    const rigName = canonical(track.name.slice(0, dot));
    const prop = track.name.slice(dot + 1);
    const boneName = rigMap[rigName];
    const vrmNode = boneName ? vrm.humanoid.getNormalizedBoneNode(boneName) : null;
    const rigNode = nodes.get(rigName);
    if (!vrmNode || !rigNode) continue;

    rigNode.getWorldQuaternion(restRotInv).invert();
    rigNode.parent!.getWorldQuaternion(parentRestWorld);

    if (track instanceof THREE.QuaternionKeyframeTrack) {
      const v = track.values.slice();
      for (let i = 0; i < v.length; i += 4) {
        q.fromArray(v, i).premultiply(parentRestWorld).multiply(restRotInv).toArray(v, i);
      }
      if (isV0) for (let i = 0; i < v.length; i += 2) v[i] = -v[i];
      tracks.push(new THREE.QuaternionKeyframeTrack(`${vrmNode.name}.${prop}`, track.times, v));
    } else if (track instanceof THREE.VectorKeyframeTrack && prop === 'position' && boneName === 'hips') {
      const v = track.values.map((x, i) => (isV0 && i % 3 !== 1 ? -x : x) * hipsScale);
      if (inPlace) {
        // Keep the hips over the avatar's origin so walks/dances stay in place.
        for (let i = 0; i < v.length; i += 3) {
          v[i] = 0;
          v[i + 2] = 0;
        }
      }
      tracks.push(new THREE.VectorKeyframeTrack(`${vrmNode.name}.${prop}`, track.times, v));
    }
  }
  if (!tracks.length) throw new Error('No Mixamo bones matched this model');
  return new THREE.AnimationClip(fileName, src.duration, tracks);
}

function stripRootMotion(clip: THREE.AnimationClip, vrm: VRM) {
  const hips = vrm.humanoid.getNormalizedBoneNode('hips');
  if (!hips) return;
  for (const t of clip.tracks) {
    if (t.name === `${hips.name}.position`) {
      for (let i = 0; i < t.values.length; i += 3) {
        t.values[i] = 0;
        t.values[i + 2] = 0;
      }
    }
  }
}
