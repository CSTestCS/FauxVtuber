// Renderer, camera and lighting.

import * as THREE from 'three';
import type { LightSettings, ViewSettings } from './settings';

export class Stage {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene = new THREE.Scene();
  readonly camera = new THREE.PerspectiveCamera(30, 1, 0.05, 100);
  readonly ambient = new THREE.AmbientLight();
  readonly key = new THREE.DirectionalLight();
  readonly rim = new THREE.DirectionalLight();
  readonly guides = new THREE.Group();

  constructor(canvas: HTMLCanvasElement) {
    this.renderer = new THREE.WebGLRenderer({
      canvas,
      alpha: true,
      antialias: true,
      premultipliedAlpha: true,
      preserveDrawingBuffer: false,
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;

    this.scene.add(this.ambient, this.key, this.key.target, this.rim, this.rim.target);

    const grid = new THREE.GridHelper(4, 8, 0x7c5cff, 0x444466);
    (grid.material as THREE.Material).transparent = true;
    (grid.material as THREE.Material).opacity = 0.35;
    this.guides.add(grid);
    this.scene.add(this.guides);

    this.resize();
    window.addEventListener('resize', () => this.resize());
  }

  resize() {
    const w = window.innerWidth;
    const h = window.innerHeight;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  applyView(v: ViewSettings) {
    this.camera.fov = v.fov;
    this.camera.position.set(0, v.camHeight, v.camDistance);
    this.camera.lookAt(0, v.camHeight - 0.15, 0);
    this.camera.updateProjectionMatrix();
    if (v.background === 'transparent') this.renderer.setClearColor(0x000000, 0);
    else this.renderer.setClearColor(new THREE.Color(v.bgColor), 1);
    document.body.classList.toggle('opaque-bg', v.background !== 'transparent');
  }

  applyLighting(l: LightSettings) {
    this.ambient.color.set(l.ambientColor);
    this.ambient.intensity = l.ambientIntensity;
    place(this.key, l.keyAzimuth, l.keyElevation);
    this.key.color.set(l.keyColor);
    this.key.intensity = l.keyIntensity;
    place(this.rim, l.rimAzimuth, l.rimElevation);
    this.rim.color.set(l.rimColor);
    this.rim.intensity = l.rimIntensity;
  }

  render() {
    this.renderer.render(this.scene, this.camera);
  }
}

function place(light: THREE.DirectionalLight, azimuthDeg: number, elevationDeg: number) {
  const az = THREE.MathUtils.degToRad(azimuthDeg);
  const el = THREE.MathUtils.degToRad(elevationDeg);
  light.position.set(Math.sin(az) * Math.cos(el), Math.sin(el), Math.cos(az) * Math.cos(el)).multiplyScalar(5);
  light.target.position.set(0, 0, 0);
}
