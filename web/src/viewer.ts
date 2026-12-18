import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import type { SolveResult, LedStatus } from './core/types';

const STATUS_COLOR: Record<LedStatus, number> = {
  located: 0x5bb98c,
  interpolated: 0xd9a441,
  suspect: 0xe5484d,
  missing: 0x55555c,
};

export class MapViewer {
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera = new THREE.PerspectiveCamera(50, 1, 0.01, 1000);
  private controls: OrbitControls;
  private group = new THREE.Group();
  private points: THREE.Points | null = null;
  private res: SolveResult | null = null;
  private highlightMesh: THREE.Mesh;
  onPick: ((index: number) => void) | null = null;

  constructor(private el: HTMLElement) {
    this.renderer = new THREE.WebGLRenderer({ antialias: true });
    this.renderer.setPixelRatio(Math.min(2, window.devicePixelRatio));
    this.scene.background = new THREE.Color(0x101012);
    el.appendChild(this.renderer.domElement);
    this.camera.up.set(0, 0, 1);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.scene.add(this.group);
    this.highlightMesh = new THREE.Mesh(new THREE.SphereGeometry(1, 16, 12), new THREE.MeshBasicMaterial({ color: 0xffffff, wireframe: true }));
    this.highlightMesh.visible = false;
    this.scene.add(this.highlightMesh);
    new ResizeObserver(() => this.resize()).observe(el);
    this.resize();
    let down: { x: number; y: number } | null = null;
    this.renderer.domElement.addEventListener('pointerdown', (e) => (down = { x: e.clientX, y: e.clientY }));
    this.renderer.domElement.addEventListener('pointerup', (e) => {
      if (down && Math.hypot(e.clientX - down.x, e.clientY - down.y) < 6) this.pick(e);
      down = null;
    });
    const loop = () => {
      this.controls.update();
      this.renderer.render(this.scene, this.camera);
      requestAnimationFrame(loop);
    };
    loop();
  }

  private resize() {
    const w = this.el.clientWidth || 300, h = this.el.clientHeight || 300;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  show(res: SolveResult) {
    this.res = res;
    this.group.clear();
    const leds = res.leds.filter((l) => l.status !== 'missing');
    if (!leds.length) return;
    const pos = new Float32Array(leds.length * 3);
    const col = new Float32Array(leds.length * 3);
    const c = new THREE.Color();
    leds.forEach((l, k) => {
      pos.set([l.x, l.y, l.z], k * 3);
      c.set(STATUS_COLOR[l.status]);
      col.set([c.r, c.g, c.b], k * 3);
    });
    const box = new THREE.Box3().setFromArray(pos);
    const size = box.getSize(new THREE.Vector3()).length() || 1;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    this.points = new THREE.Points(g, new THREE.PointsMaterial({ size: size * 0.012, vertexColors: true }));
    this.points.userData.indices = leds.map((l) => l.i);
    this.group.add(this.points);
    // chain line
    const lineG = new THREE.BufferGeometry().setFromPoints(leds.map((l) => new THREE.Vector3(l.x, l.y, l.z)));
    this.group.add(new THREE.Line(lineG, new THREE.LineBasicMaterial({ color: 0x2c2c31 })));
    // cameras
    for (const cam of res.cameras) {
      const m = new THREE.Mesh(new THREE.SphereGeometry(size * 0.01, 8, 6), new THREE.MeshBasicMaterial({ color: 0x6fa8dc }));
      m.position.set(...cam.center);
      this.group.add(m);
    }
    // ground grid
    const grid = new THREE.GridHelper(size, 10, 0x232327, 0x232327);
    grid.rotation.x = Math.PI / 2;
    const center = box.getCenter(new THREE.Vector3());
    grid.position.set(center.x, center.y, box.min.z);
    this.group.add(grid);
    this.group.add(new THREE.AxesHelper(size * 0.15));
    this.highlightMesh.scale.setScalar(size * 0.02);
    this.controls.target.copy(center);
    this.camera.position.set(center.x, center.y - size * 1.4, center.z + size * 0.4);
    this.camera.near = size / 1000;
    this.camera.far = size * 100;
    this.camera.updateProjectionMatrix();
  }

  highlight(index: number | null) {
    const l = index == null ? null : this.res?.leds[index];
    this.highlightMesh.visible = !!l && l.status !== 'missing';
    if (l) this.highlightMesh.position.set(l.x, l.y, l.z);
  }

  private pick(e: PointerEvent) {
    if (!this.points) return;
    const r = this.renderer.domElement.getBoundingClientRect();
    const ndc = new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
    const ray = new THREE.Raycaster();
    ray.params.Points = { threshold: (this.points.material as THREE.PointsMaterial).size * 0.8 };
    ray.setFromCamera(ndc, this.camera);
    const hit = ray.intersectObject(this.points)[0];
    if (hit?.index != null) this.onPick?.(this.points.userData.indices[hit.index]);
  }
}
