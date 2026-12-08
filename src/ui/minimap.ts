import * as THREE from "three";
import type { LoadedMission } from "../world/mission.ts";

/**
 * Top-down map of the mission rendered once (orthographic, 2048 px) into a canvas.
 * Small minimap in the corner, M toggles a big map. Click = teleport.
 */
export class Minimap {
  private readonly el: HTMLElement;
  private readonly canvas: HTMLCanvasElement;
  private readonly overlay: HTMLCanvasElement;
  private image: HTMLCanvasElement | null = null;
  private bounds = new THREE.Box3();
  private big = false;
  private markers: { x: number; z: number; color: string }[] = [];
  onTeleport?: (x: number, z: number) => void;

  constructor(el: HTMLElement) {
    this.el = el;
    this.canvas = document.createElement("canvas");
    this.overlay = document.createElement("canvas");
    el.append(this.canvas, this.overlay);
    el.addEventListener("click", (e) => {
      const r = this.canvas.getBoundingClientRect();
      const u = (e.clientX - r.left) / r.width;
      const v = (e.clientY - r.top) / r.height;
      if (u < 0 || u > 1 || v < 0 || v > 1) return;
      const s = this.bounds.getSize(new THREE.Vector3());
      this.onTeleport?.(this.bounds.min.x + u * s.x, this.bounds.min.z + v * s.z);
      if (this.big) this.toggleBig();
    });
    this.resize();
  }

  toggleBig() {
    this.big = !this.big;
    this.el.classList.toggle("big", this.big);
    this.resize();
  }

  /** Highlighted points (search results) in three.js world space. */
  setMarkers(points: THREE.Vector3[], color = "#ff4d4d") {
    this.markers = points.map((p) => ({ x: p.x, z: p.z, color }));
  }

  private resize() {
    const size = this.big ? Math.min(window.innerWidth, window.innerHeight) - 80 : 220;
    for (const c of [this.canvas, this.overlay]) {
      c.width = c.height = size;
      c.style.width = c.style.height = `${size}px`;
    }
    this.drawBase();
  }

  render(renderer: THREE.WebGLRenderer, scene: THREE.Scene, mission: LoadedMission) {
    // square bounds around the whole mission
    const b = new THREE.Box3().setFromObject(mission.layers.scene4ds.children.length ? mission.layers.scene4ds : mission.root);
    const c = b.getCenter(new THREE.Vector3());
    const half = Math.max(b.max.x - b.min.x, b.max.z - b.min.z) / 2 + 20;
    this.bounds.set(new THREE.Vector3(c.x - half, b.min.y, c.z - half), new THREE.Vector3(c.x + half, b.max.y, c.z + half));

    const SIZE = 2048;
    const cam = new THREE.OrthographicCamera(-half, half, half, -half, 1, b.max.y - b.min.y + 2000);
    cam.position.set(c.x, b.max.y + 1000, c.z);
    cam.up.set(0, 0, -1);
    cam.lookAt(c.x, b.min.y, c.z);
    cam.updateMatrixWorld();
    const rt = new THREE.WebGLRenderTarget(SIZE, SIZE, { samples: 4 });
    rt.texture.colorSpace = THREE.SRGBColorSpace; // same tone as the screen
    const prev = { fog: scene.fog, bg: scene.background, backdrop: mission.layers.backdrop.visible, glows: mission.layers.glows.visible };
    scene.fog = null;
    scene.background = new THREE.Color(0x1d2a33);
    mission.layers.backdrop.visible = false;
    mission.layers.glows.visible = false;
    // show the whole mission in full detail
    renderer.setRenderTarget(rt);
    renderer.render(scene, cam);
    renderer.setRenderTarget(null);
    scene.fog = prev.fog;
    scene.background = prev.bg;
    mission.layers.backdrop.visible = prev.backdrop;
    mission.layers.glows.visible = prev.glows;

    const pixels = new Uint8Array(SIZE * SIZE * 4);
    renderer.readRenderTargetPixels(rt, 0, 0, SIZE, SIZE, pixels);
    rt.dispose();
    const img = document.createElement("canvas");
    img.width = img.height = SIZE;
    const ctx = img.getContext("2d")!;
    const data = ctx.createImageData(SIZE, SIZE);
    for (let y = 0; y < SIZE; y++) data.data.set(pixels.subarray((SIZE - 1 - y) * SIZE * 4, (SIZE - y) * SIZE * 4), y * SIZE * 4);
    ctx.putImageData(data, 0, 0);
    this.image = img;
    this.drawBase();
  }

  private drawBase() {
    const ctx = this.canvas.getContext("2d")!;
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    if (this.image) ctx.drawImage(this.image, 0, 0, this.canvas.width, this.canvas.height);
  }

  /** draw camera marker; call every frame (cheap) */
  update(camera: THREE.Camera) {
    if (!this.image) return;
    const ctx = this.overlay.getContext("2d")!;
    const W = this.overlay.width;
    ctx.clearRect(0, 0, W, W);
    const s = this.bounds.getSize(new THREE.Vector3());
    const toPx = (x: number, z: number) => [((x - this.bounds.min.x) / s.x) * W, ((z - this.bounds.min.z) / s.z) * W];
    for (const m of this.markers) {
      const [mx, my] = toPx(m.x, m.z);
      ctx.fillStyle = m.color;
      ctx.beginPath();
      ctx.arc(mx, my, this.big ? 4 : 2.5, 0, Math.PI * 2);
      ctx.fill();
    }
    const [px, py] = toPx(camera.position.x, camera.position.z);
    const dir = new THREE.Vector3();
    camera.getWorldDirection(dir);
    const a = Math.atan2(dir.z, dir.x);
    ctx.save();
    ctx.translate(px, py);
    ctx.rotate(a);
    ctx.fillStyle = "#ffcc33";
    ctx.strokeStyle = "#000";
    ctx.beginPath();
    ctx.moveTo(10, 0);
    ctx.lineTo(-6, -6);
    ctx.lineTo(-3, 0);
    ctx.lineTo(-6, 6);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }
}
