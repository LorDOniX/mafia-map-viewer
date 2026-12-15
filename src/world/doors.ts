// Doors: scene2 special objects of type 6 – and drawbridge leaves (type 20, no data), which lift
// around their frame's Z axis when the bridges are raised (button in the panel).
// Doors: scene2 special objects of type 6. Almost all are frames of scene.4ds (with their child
// frames: handles, glass …) – mission.ts keeps those parts out of the static batches and hands them
// over here. They swing around the frame's own Y axis when the camera comes close.
// Special data (70 bytes): u32 8, u8 ?, u8 open1, u8 open2, f32 open angle, u8 starts open, u8 locked,
// f32 close speed, f32 open speed (rad/ms), 3 × char[16] sounds (open, close, locked), u8 ?
import * as THREE from "three";
import type { ModelPart } from "./assets.ts";

export interface DoorDef {
  name: string;
  /** door frame (= hinge) matrix, mission space */
  frame: THREE.Matrix4;
  parts: ModelPart[];
  data: Uint8Array;
  kind: "door" | "bridge";
}

const BRIDGE_ANGLE = THREE.MathUtils.degToRad(65);
const BRIDGE_SPEED = THREE.MathUtils.degToRad(5); // per second

const latin1 = (b: Uint8Array) => Array.from(b, (c) => String.fromCharCode(c)).join("").replace(/\0.*$/s, "");

export function parseDoorData(d: Uint8Array) {
  const dv = new DataView(d.buffer, d.byteOffset, d.byteLength);
  const ok = d.length >= 21;
  return {
    open1: ok ? d[5] !== 0 : true,
    open2: ok ? d[6] !== 0 : false,
    angle: ok ? THREE.MathUtils.clamp(dv.getFloat32(7, true), 0.1, Math.PI) : Math.PI / 2,
    startsOpen: ok && d[11] !== 0,
    locked: ok && d[12] !== 0,
    closeSpeed: ok ? THREE.MathUtils.clamp(dv.getFloat32(13, true) * 1000, 0.4, 8) : 2,
    openSpeed: ok ? THREE.MathUtils.clamp(dv.getFloat32(17, true) * 1000, 0.4, 8) : 2,
    sounds: d.length >= 69 ? [latin1(d.subarray(21, 37)), latin1(d.subarray(37, 53)), latin1(d.subarray(53, 69))] : [],
  };
}

interface Door {
  def: DoorDef;
  info: ReturnType<typeof parseDoorData>;
  pivot: THREE.Group;
  /** current / target angle (radians, signed) */
  angle: number;
  target: number;
  /** hinge position + door centre, mission space */
  hinge: THREE.Vector3;
  center: THREE.Vector3;
  /** door plane normal (frame local z) in mission space */
  normal: THREE.Vector3;
  bridge: boolean;
  /** +1 / -1: which way the leaf extends from its hinge (local x) */
  bridgeSign: number;
}

const OPEN_DIST = 3; // m from the door centre
const CLOSE_DIST = 5;

export class Doors {
  readonly group = new THREE.Group();
  private doors: Door[] = [];
  auto = true;
  /** called with the sound file when a door starts opening / closing */
  onSound: ((file: string, at: THREE.Vector3) => void) | null = null;

  constructor(defs: DoorDef[]) {
    this.group.name = "doors";
    const inv = new THREE.Matrix4();
    for (const def of defs) {
      const pivot = new THREE.Group();
      pivot.name = def.name;
      pivot.matrixAutoUpdate = false;
      inv.copy(def.frame).invert();
      const box = new THREE.Box3();
      for (const part of def.parts) {
        const lod = part.lods[0];
        if (!lod) continue;
        const mesh = new THREE.Mesh(lod.geometry, lod.materials.length === 1 ? lod.materials[0] : lod.materials);
        mesh.name = part.name;
        mesh.matrixAutoUpdate = false;
        mesh.matrix.multiplyMatrices(inv, part.matrix); // relative to the hinge
        mesh.userData.door = def.name;
        pivot.add(mesh);
        lod.geometry.computeBoundingBox();
        if (lod.geometry.boundingBox) box.union(lod.geometry.boundingBox.clone().applyMatrix4(part.matrix));
      }
      if (!pivot.children.length) continue;
      this.group.add(pivot);
      const info = parseDoorData(def.data);
      const bridge = def.kind === "bridge";
      // the leaf lies on the +x or -x side of the hinge
      const localBox = new THREE.Box3();
      for (const m of pivot.children as THREE.Mesh[]) if (m.geometry.boundingBox) localBox.union(m.geometry.boundingBox.clone().applyMatrix4(m.matrix));
      const hinge = new THREE.Vector3().setFromMatrixPosition(def.frame);
      const door: Door = {
        def,
        info,
        pivot,
        angle: 0,
        target: 0,
        hinge,
        center: box.isEmpty() ? hinge.clone() : box.getCenter(new THREE.Vector3()),
        normal: new THREE.Vector3(0, 0, 1).transformDirection(def.frame),
        bridge,
        bridgeSign: localBox.isEmpty() || localBox.max.x + localBox.min.x >= 0 ? 1 : -1,
      };
      if (info.startsOpen && !bridge) door.angle = door.target = info.open1 ? info.angle : -info.angle;
      this.place(door);
      this.doors.push(door);
    }
  }

  get count() {
    return this.doors.length;
  }
  get bridgeCount() {
    return this.doors.filter((d) => d.bridge).length;
  }
  get bridgesRaised() {
    return this.doors.some((d) => d.bridge && d.target !== 0);
  }

  /** centres of the drawbridge leaves that are not fully down (mission space) */
  raisedBridges(): THREE.Vector3[] {
    return this.doors.filter((d) => d.bridge && (d.angle !== 0 || d.target !== 0)).map((d) => d.center);
  }

  /** raise / lower all drawbridges */
  setBridges(raise: boolean) {
    for (const d of this.doors) if (d.bridge) d.target = raise ? d.bridgeSign * BRIDGE_ANGLE : 0;
  }

  private place(d: Door) {
    d.pivot.matrix.copy(d.def.frame).multiply(d.bridge ? new THREE.Matrix4().makeRotationZ(d.angle) : new THREE.Matrix4().makeRotationY(d.angle));
    d.pivot.matrixWorldNeedsUpdate = true;
  }

  /** open / close a door explicitly (e.g. from a click), viewer at `from` (mission space) */
  toggle(name: string, from: THREE.Vector3) {
    const d = this.doors.find((x) => x.def.name === name);
    if (d) this.setOpen(d, d.target === 0, from);
  }

  private setOpen(d: Door, open: boolean, from: THREE.Vector3) {
    if (open && d.info.locked) {
      if (d.info.sounds[2]) this.onSound?.(d.info.sounds[2], d.center);
      return;
    }
    let target = 0;
    if (open) {
      // swing away from the viewer when the door can open both ways
      const side = Math.sign(new THREE.Vector3().subVectors(from, d.hinge).dot(d.normal)) || 1;
      const sign = d.info.open1 && d.info.open2 ? -side : d.info.open2 && !d.info.open1 ? -1 : 1;
      target = sign * d.info.angle;
    }
    if (target === d.target) return;
    d.target = target;
    const snd = open ? d.info.sounds[0] : d.info.sounds[1];
    if (snd) this.onSound?.(snd, d.center);
  }

  /** viewer position in mission space */
  update(dt: number, viewer: THREE.Vector3) {
    dt = Math.min(dt, 0.1);
    for (const d of this.doors) {
      if (this.auto && !d.bridge) {
        const dist = d.center.distanceTo(viewer);
        if (d.target === 0 && dist < OPEN_DIST && !d.info.locked) this.setOpen(d, true, viewer);
        else if (d.target !== 0 && dist > CLOSE_DIST && !d.info.startsOpen) this.setOpen(d, false, viewer);
      }
      if (d.angle === d.target) continue;
      const speed = d.bridge ? BRIDGE_SPEED : d.target === 0 ? d.info.closeSpeed : d.info.openSpeed;
      const step = speed * dt;
      d.angle = Math.abs(d.target - d.angle) <= step ? d.target : d.angle + Math.sign(d.target - d.angle) * step;
      this.place(d);
    }
  }

  dispose() {
    this.group.removeFromParent();
  }
}
