// Retargets Mixamo FBX animations (and loads .vrma) onto a VRM humanoid.
// Works with Mixamo's own skeleton and with VRoid skeletons (J_Bip_*) that
// were uploaded to Mixamo.

import * as THREE from 'three';
import { FBXLoader } from 'three/examples/jsm/loaders/FBXLoader.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { VRMHumanBoneParentMap, type VRM, type VRMHumanBoneName } from '@pixiv/three-vrm';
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

const VROID_CENTER: Record<string, VRMHumanBoneName> = {
  Hips: 'hips', Spine: 'spine', Chest: 'chest', UpperChest: 'upperChest', Neck: 'neck', Head: 'head',
};
// VRoid side-bone suffix -> VRM bone name without the left/right prefix
const VROID_SIDE: Record<string, string> = {
  Shoulder: 'Shoulder', UpperArm: 'UpperArm', LowerArm: 'LowerArm', Hand: 'Hand',
  UpperLeg: 'UpperLeg', LowerLeg: 'LowerLeg', Foot: 'Foot', ToeBase: 'Toes',
  Thumb1: 'ThumbMetacarpal', Thumb2: 'ThumbProximal', Thumb3: 'ThumbDistal',
  Index1: 'IndexProximal', Index2: 'IndexIntermediate', Index3: 'IndexDistal',
  Middle1: 'MiddleProximal', Middle2: 'MiddleIntermediate', Middle3: 'MiddleDistal',
  Ring1: 'RingProximal', Ring2: 'RingIntermediate', Ring3: 'RingDistal',
  Little1: 'LittleProximal', Little2: 'LittleIntermediate', Little3: 'LittleDistal',
};

/** Strip FBX namespaces ("mixamorig1:Hips", "Armature|Hips", "rig:J_Bip_C_Hips"). */
function stripNamespace(name: string): string {
  if (/^mixamorig\d*:?/.test(name)) return name.replace(/^mixamorig\d*:?/, 'mixamorig');
  return name.replace(/^.*[:|]/, '');
}

/**
 * Works out which VRM humanoid bone a source skeleton node drives. Supports
 * Mixamo's own rig, VRoid's J_Bip_* rig (what you get when a VRoid model is
 * uploaded to Mixamo) and, as a fallback, the loaded model's own bone names.
 */
function boneMapper(vrm: VRM) {
  const own = new Map<string, VRMHumanBoneName>();
  for (const [bone, node] of Object.entries(vrm.humanoid.humanBones)) {
    if (node?.node?.name) own.set(stripNamespace(node.node.name).toLowerCase(), bone as VRMHumanBoneName);
  }
  return (rawName: string): VRMHumanBoneName | null => {
    const name = stripNamespace(rawName);
    if (rigMap[name]) return rigMap[name];
    const m = /^J_Bip_([CLR])_(\w+)$/.exec(name);
    if (m) {
      if (m[1] === 'C') return VROID_CENTER[m[2]] ?? null;
      const part = VROID_SIDE[m[2]];
      if (part) return ((m[1] === 'L' ? 'left' : 'right') + part) as VRMHumanBoneName;
    }
    return own.get(name.toLowerCase()) ?? null;
  };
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

  // Map source nodes to VRM bones. Some exports contain duplicate node names;
  // the first (outermost) one is the one animation tracks bind to.
  const mapBone = boneMapper(vrm);
  const sourceFor = new Map<VRMHumanBoneName, THREE.Object3D>();
  asset.traverse((o) => {
    const bone = mapBone(o.name);
    if (bone && !sourceFor.has(bone)) sourceFor.set(bone, o);
  });
  const hipsNode = sourceFor.get('hips');
  if (!hipsNode) {
    const names: string[] = [];
    asset.traverse((o) => (o as THREE.Bone).isBone && names.length < 6 && names.push(o.name));
    throw new Error(`Could not find a hips bone in this rig (bones: ${names.join(', ') || 'none'})`);
  }

  // The VRM bones we will animate, each with the nearest existing ancestor bone.
  const targets: { bone: VRMHumanBoneName; node: THREE.Object3D; parent: VRMHumanBoneName | null }[] = [];
  for (const bone of Object.keys(VRMHumanBoneParentMap) as VRMHumanBoneName[]) {
    const node = vrm.humanoid.getNormalizedBoneNode(bone);
    if (!node) continue;
    let parent = VRMHumanBoneParentMap[bone];
    while (parent && !vrm.humanoid.getNormalizedBoneNode(parent)) parent = VRMHumanBoneParentMap[parent];
    targets.push({ bone, node, parent });
  }
  // Parents first so world deltas can be inherited by unmapped bones.
  const depth = (b: VRMHumanBoneName | null): number => (b ? 1 + depth(VRMHumanBoneParentMap[b]) : 0);
  targets.sort((a, b) => depth(a.bone) - depth(b.bone));

  // Rest pose (the skeleton as loaded, before the clip is applied).
  asset.updateMatrixWorld(true);
  const restInv = new Map<VRMHumanBoneName, THREE.Quaternion>();
  for (const [bone, node] of sourceFor) restInv.set(bone, node.getWorldQuaternion(new THREE.Quaternion()).invert());
  const restHips = hipsNode.getWorldPosition(new THREE.Vector3());
  const vrmHipsHeight = vrm.humanoid.normalizedRestPose.hips?.position?.[1] ?? 1;
  const hipsScale = vrmHipsHeight / (Math.abs(restHips.y) > 1e-3 ? restHips.y : 1);
  const isV0 = vrm.meta?.metaVersion === '0';

  // Sample the source animation at every keyframe time (capped at 60 fps) and
  // convert world-space rotation deltas into VRM normalized-bone rotations.
  // Sampling (rather than copying tracks) correctly handles extra bones such as
  // an animated "Root" above the hips, and rigs whose hierarchy differs.
  const timeSet = new Set<number>();
  for (const t of src.tracks) for (const x of t.times) timeSet.add(Math.round(x * 60) / 60);
  const times = [...timeSet].filter((t) => t <= src.duration + 1e-4).sort((a, b) => a - b);
  if (!times.length) times.push(0);

  const mixer = new THREE.AnimationMixer(asset);
  const action = mixer.clipAction(src);
  action.play();

  const quatValues = new Map<VRMHumanBoneName, Float32Array>();
  for (const t of targets) quatValues.set(t.bone, new Float32Array(times.length * 4));
  const hipsPos = new Float32Array(times.length * 3);
  const worldDelta = new Map<VRMHumanBoneName, THREE.Quaternion>();
  const q = new THREE.Quaternion();
  const p = new THREE.Vector3();

  times.forEach((time, i) => {
    mixer.setTime(time);
    asset.updateMatrixWorld(true);
    worldDelta.clear();
    for (const t of targets) {
      const srcNode = sourceFor.get(t.bone);
      const parentDelta = t.parent ? worldDelta.get(t.parent)! : new THREE.Quaternion();
      const delta = srcNode
        ? srcNode.getWorldQuaternion(new THREE.Quaternion()).multiply(restInv.get(t.bone)!)
        : parentDelta.clone();
      worldDelta.set(t.bone, delta);
      q.copy(parentDelta).invert().multiply(delta);
      if (isV0) {
        q.x = -q.x;
        q.z = -q.z;
      }
      q.toArray(quatValues.get(t.bone)!, i * 4);
    }
    hipsNode.getWorldPosition(p).multiplyScalar(hipsScale);
    if (isV0) {
      p.x = -p.x;
      p.z = -p.z;
    }
    if (inPlace) {
      // Keep the hips over the avatar's origin so walks/dances stay in place.
      p.x = 0;
      p.z = 0;
    }
    p.toArray(hipsPos, i * 3);
  });
  mixer.stopAllAction();

  const timeArr = Float32Array.from(times);
  const tracks: THREE.KeyframeTrack[] = [];
  for (const t of targets) {
    // Skip bones that never move (unmapped leaves) to keep the clip small.
    const v = quatValues.get(t.bone)!;
    let moves = false;
    for (let i = 0; i < v.length && !moves; i += 4) moves = Math.abs(v[i + 3]) < 0.99999;
    if (!moves && !sourceFor.has(t.bone)) continue;
    tracks.push(new THREE.QuaternionKeyframeTrack(`${t.node.name}.quaternion`, timeArr, v));
  }
  const hipsTarget = vrm.humanoid.getNormalizedBoneNode('hips')!;
  tracks.push(new THREE.VectorKeyframeTrack(`${hipsTarget.name}.position`, timeArr, hipsPos));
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
