import * as THREE from "three";

/**
 * Free-fly camera: hold left/right mouse to look (or pointer-lock mode: click, then just move the mouse; Esc releases), WASD to move, Q/E (or Space/C) down/up,
 * Shift = fast, Ctrl = slow, mouse wheel = change base speed.
 */
export class FlyControls {
  speed = 30; // m/s
  /** When true, a click locks the pointer and plain mouse movement turns the camera (Esc releases). */
  pointerLockMode = false;
  private yaw = 0;
  private pitch = 0;
  readonly keys = new Set<string>();
  private dragging = false;
  private readonly camera: THREE.PerspectiveCamera;
  private readonly dom: HTMLElement;

  constructor(camera: THREE.PerspectiveCamera, dom: HTMLElement) {
    this.camera = camera;
    this.syncFromCamera();
    dom.addEventListener("contextmenu", (e) => e.preventDefault());
    dom.addEventListener("pointerdown", (e) => {
      if (this.pointerLockMode) {
        if (document.pointerLockElement !== dom) dom.requestPointerLock();
        return;
      }
      this.dragging = true;
      dom.setPointerCapture(e.pointerId);
    });
    dom.addEventListener("pointerup", (e) => {
      if (!this.dragging) return;
      this.dragging = false;
      dom.releasePointerCapture(e.pointerId);
    });
    // pointer lock delivers mousemove on the document, not pointermove on the canvas
    document.addEventListener("mousemove", (e) => {
      if (document.pointerLockElement !== dom) return;
      this.rotate(e.movementX, e.movementY);
    });
    dom.addEventListener("pointermove", (e) => {
      if (!this.dragging || document.pointerLockElement === dom) return;
      this.rotate(e.movementX, e.movementY);
    });
    this.dom = dom;
    this.installInput(dom);
  }

  get locked(): boolean {
    return document.pointerLockElement === this.dom;
  }

  setPointerLockMode(on: boolean) {
    this.pointerLockMode = on;
    if (!on && this.locked) document.exitPointerLock();
  }

  /** performance.now() of the last mouse look (the car camera waits a moment before swinging back) */
  lastRotate = 0;

  get angles() {
    return { yaw: this.yaw, pitch: this.pitch };
  }

  setAngles(yaw: number, pitch: number) {
    this.yaw = yaw;
    this.pitch = THREE.MathUtils.clamp(pitch, -Math.PI / 2 + 0.01, Math.PI / 2 - 0.01);
    this.apply();
  }

  private rotate(dx: number, dy: number) {
    this.lastRotate = performance.now();
    this.yaw -= dx * 0.0025;
    this.pitch = THREE.MathUtils.clamp(this.pitch - dy * 0.0025, -Math.PI / 2 + 0.01, Math.PI / 2 - 0.01);
    this.apply();
  }

  private installInput(dom: HTMLElement) {
    dom.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        this.speed = THREE.MathUtils.clamp(this.speed * (e.deltaY < 0 ? 1.2 : 1 / 1.2), 1, 2000);
      },
      { passive: false },
    );
    window.addEventListener("keydown", (e) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") return;
      this.keys.add(e.code);
    });
    window.addEventListener("keyup", (e) => this.keys.delete(e.code));
    window.addEventListener("blur", () => this.keys.clear());
  }

  syncFromCamera() {
    const e = new THREE.Euler().setFromQuaternion(this.camera.quaternion, "YXZ");
    this.yaw = e.y;
    this.pitch = e.x;
  }

  lookAt(target: THREE.Vector3) {
    this.camera.lookAt(target);
    this.syncFromCamera();
  }

  private apply() {
    this.camera.quaternion.setFromEuler(new THREE.Euler(this.pitch, this.yaw, 0, "YXZ"));
  }

  update(dt: number) {
    const k = this.keys;
    const move = new THREE.Vector3(
      (k.has("KeyD") ? 1 : 0) - (k.has("KeyA") ? 1 : 0),
      (k.has("KeyE") || k.has("Space") ? 1 : 0) - (k.has("KeyQ") || k.has("KeyC") ? 1 : 0),
      (k.has("KeyS") ? 1 : 0) - (k.has("KeyW") ? 1 : 0),
    );
    if (move.lengthSq() === 0) return;
    let s = this.speed;
    if (k.has("ShiftLeft") || k.has("ShiftRight")) s *= 5;
    if (k.has("ControlLeft") || k.has("ControlRight")) s *= 0.2;
    move.normalize().multiplyScalar(s * dt);
    const up = move.y;
    move.y = 0;
    move.applyQuaternion(this.camera.quaternion);
    this.camera.position.add(move);
    this.camera.position.y += up;
  }
}
