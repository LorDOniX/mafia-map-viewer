import * as THREE from "three";
import { fetchGameFile, loadModel } from "./assets.ts";
import type { LoadedMission } from "./mission.ts";
import { parseCheckBin, parseRoadBin, parseKlz } from "../formats/navigation.ts";
import { FrameType } from "../formats/fourds.ts";
import { ObjectType } from "../formats/scene2.ts";
import { parseEffectsBin, parseEffectNames } from "../formats/effects.ts";

/**
 * Visualisation of the "invisible" mission data. Every layer is built lazily on first use and
 * lives under the mirrored mission root, so all coordinates stay in mission space.
 */
export type DebugLayerId = "check" | "road" | "collision" | "sectors" | "markers" | "effects";

export const DEBUG_LAYERS: [DebugLayerId, string][] = [
  ["check", "AI cesty chodců a aut (check.bin)"],
  ["road", "křižovatky a body silnic (road.bin)"],
  ["collision", "kolize (tree.klz)"],
  ["sectors", "sektory a okludery (scene.4ds)"],
  ["markers", "světla, zvuky, kamery, skripty (scene2.bin)"],
  ["effects", "efekty mise – kouř, oheň, fontány (effects.bin)"],
];

const CHECK_COLORS: Record<number, number> = { 1: 0x40ff60, 2: 0xffa030, 4: 0x40a0ff, 8: 0xff40ff, 16: 0xffff40 };

const MARKER_COLORS: Record<number, number> = {
  [ObjectType.Light]: 0xffee66,
  [ObjectType.Sound]: 0x44ddff,
  [ObjectType.Camera]: 0xff66cc,
  [ObjectType.Script]: 0xaaff44,
  [ObjectType.Occluder]: 0x888888,
};

function overlayMaterial(color: number | null, opacity = 1): THREE.LineBasicMaterial {
  return new THREE.LineBasicMaterial({ color: color ?? 0xffffff, vertexColors: color === null, transparent: opacity < 1, opacity, depthTest: true, fog: false });
}

/** text label facing the camera, ~0.5 m tall per line */
function textSprite(text: string, color: number): THREE.Sprite {
  const c = document.createElement("canvas");
  const ctx = c.getContext("2d")!;
  const font = "600 28px system-ui, sans-serif";
  ctx.font = font;
  c.width = Math.ceil(ctx.measureText(text).width) + 16;
  c.height = 40;
  ctx.font = font;
  ctx.fillStyle = "rgba(0,0,0,0.6)";
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.fillStyle = `#${color.toString(16).padStart(6, "0")}`;
  ctx.textBaseline = "middle";
  ctx.fillText(text, 8, c.height / 2);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthTest: false, fog: false }));
  s.scale.set((c.width / c.height) * 0.5, 0.5, 1);
  s.renderOrder = 10;
  return s;
}

export class DebugLayers {
  private readonly mission: LoadedMission;
  private readonly groups = new Map<DebugLayerId, THREE.Group>();
  private readonly loading = new Map<DebugLayerId, Promise<void>>();
  status: Partial<Record<DebugLayerId, string>> = {};

  constructor(mission: LoadedMission) {
    this.mission = mission;
  }

  async setVisible(id: DebugLayerId, on: boolean): Promise<string | undefined> {
    let g = this.groups.get(id);
    if (on && !g) {
      g = new THREE.Group();
      g.name = `debug:${id}`;
      this.groups.set(id, g);
      this.mission.root.add(g);
      let p = this.loading.get(id);
      if (!p) this.loading.set(id, (p = this.build(id, g).catch((e) => void (this.status[id] = `chyba: ${(e as Error).message}`))));
      await p;
    }
    if (g) g.visible = on;
    return this.status[id];
  }

  dispose() {
    for (const g of this.groups.values()) g.removeFromParent();
  }

  private async build(id: DebugLayerId, g: THREE.Group) {
    const base = `missions/${this.mission.name}`;
    switch (id) {
      case "check": {
        const buf = await fetchGameFile(`${base}/check.bin`);
        if (!buf) return void (this.status[id] = "check.bin v misi není");
        const pts = parseCheckBin(buf);
        const pos: number[] = [];
        const col: number[] = [];
        const c = new THREE.Color();
        for (const p of pts) {
          c.setHex(CHECK_COLORS[p.type & 0xff] ?? 0xffffff);
          for (const l of p.links) {
            const q = pts[l.target];
            if (!q) continue;
            pos.push(p.position[0], p.position[1] + 0.3, p.position[2], q.position[0], q.position[1] + 0.3, q.position[2]);
            col.push(c.r, c.g, c.b, c.r, c.g, c.b);
          }
        }
        const geo = new THREE.BufferGeometry();
        geo.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
        geo.setAttribute("color", new THREE.Float32BufferAttribute(col, 3));
        g.add(new THREE.LineSegments(geo, overlayMaterial(null)));
        this.status[id] = `${pts.length} bodů · zelená = chodci, oranžová = auta, modrá = …`;
        break;
      }
      case "road": {
        const buf = await fetchGameFile(`${base}/road.bin`);
        if (!buf) return void (this.status[id] = "road.bin v misi není");
        const road = parseRoadBin(buf);
        const mk = (list: { position: number[] }[], color: number, size: number) => {
          const geo = new THREE.BufferGeometry();
          geo.setAttribute("position", new THREE.Float32BufferAttribute(list.flatMap((p) => [p.position[0], p.position[1] + 0.5, p.position[2]]), 3));
          g.add(new THREE.Points(geo, new THREE.PointsMaterial({ color, size, sizeAttenuation: true, fog: false })));
        };
        mk(road.crossroads, 0xff3030, 4);
        mk(road.waypoints, 0x30a0ff, 2);
        this.status[id] = `${road.crossroads.length} křižovatek (červeně), ${road.waypoints.length} bodů (modře)`;
        break;
      }
      case "collision":
        await this.buildCollision(g, base);
        break;
      case "sectors": {
        const tpl = this.mission.sceneModel;
        if (!tpl) return;
        const pos: number[] = [];
        const v = new THREE.Vector3();
        let n = 0;
        for (const f of tpl.raw.frames) {
          if (!f.hull || (f.type !== FrameType.Sector && f.type !== FrameType.Occluder)) continue;
          const m = tpl.frameMatrices.get(f.name)!;
          const vs = f.hull.vertices;
          const idx = f.hull.indices;
          for (let i = 0; i < idx.length; i += 3) {
            for (const [a, b] of [
              [idx[i], idx[i + 1]],
              [idx[i + 1], idx[i + 2]],
              [idx[i + 2], idx[i]],
            ]) {
              // sector hulls are stored in world space in Mafia, occluders in local space
              const mm = f.type === FrameType.Sector ? null : m;
              v.set(vs[a * 3], vs[a * 3 + 1], vs[a * 3 + 2]);
              if (mm) v.applyMatrix4(mm);
              pos.push(v.x, v.y, v.z);
              v.set(vs[b * 3], vs[b * 3 + 1], vs[b * 3 + 2]);
              if (mm) v.applyMatrix4(mm);
              pos.push(v.x, v.y, v.z);
            }
          }
          n++;
        }
        const geo = new THREE.BufferGeometry();
        geo.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
        g.add(new THREE.LineSegments(geo, overlayMaterial(0x66ffcc, 0.6)));
        this.status[id] = `${n} sektorů / okluderů`;
        break;
      }
      case "markers": {
        const byColor = new Map<number, number[]>();
        let n = 0;
        for (const o of this.mission.scene2.objects) {
          const color = MARKER_COLORS[o.type];
          const m = this.mission.objectMatrices.get(o.name);
          if (!color || !m) continue;
          const p = new THREE.Vector3().setFromMatrixPosition(m);
          let list = byColor.get(color);
          if (!list) byColor.set(color, (list = []));
          list.push(p.x, p.y, p.z);
          n++;
        }
        for (const [color, list] of byColor) {
          const geo = new THREE.BufferGeometry();
          geo.setAttribute("position", new THREE.Float32BufferAttribute(list, 3));
          g.add(new THREE.Points(geo, new THREE.PointsMaterial({ color, size: 1.5, sizeAttenuation: true, fog: false, depthTest: false })));
        }
        this.status[id] = `${n} objektů · žlutá světla, tyrkys zvuky, růžová kamery, zelená skripty`;
        break;
      }
      case "effects": {
        const [buf, txt] = await Promise.all([fetchGameFile(`${base}/effects.bin`), fetchGameFile("tables/effects.txt")]);
        const list = buf ? parseEffectsBin(buf) : [];
        if (!list.length) return void (this.status[id] = "mise nemá žádné efekty");
        const names = txt ? parseEffectNames(new TextDecoder("windows-1250").decode(txt)) : new Map<number, string>();
        const pts: number[] = [];
        for (const e of list) {
          const p = new THREE.Vector3().setFromMatrixPosition(new THREE.Matrix4().fromArray(e.matrix));
          pts.push(p.x, p.y, p.z);
          const label = textSprite(`${names.get(e.id) ?? `efekt ${e.id}`}${e.owner ? ` (${e.owner})` : ""}`, 0xffa040);
          label.position.copy(p).y += 1.2;
          g.add(label);
        }
        const geo = new THREE.BufferGeometry();
        geo.setAttribute("position", new THREE.Float32BufferAttribute(pts, 3));
        g.add(new THREE.Points(geo, new THREE.PointsMaterial({ color: 0xffa040, size: 1.5, sizeAttenuation: true, fog: false, depthTest: false })));
        this.status[id] = `${list.length} efektů (částice z effects.tbl se nekreslí, jen místa)`;
        break;
      }
    }
  }

  private async buildCollision(g: THREE.Group, base: string) {
    const buf = await fetchGameFile(`${base}/tree.klz`);
    if (!buf) return void (this.status.collision = "tree.klz v misi není");
    const klz = parseKlz(buf);
    const mission = this.mission;

    // resolve link → (positions of LOD0, world matrix): scene.4ds frame or scene2 model object
    const cache = new Map<number, { pos: THREE.BufferAttribute | THREE.InterleavedBufferAttribute; matrix: THREE.Matrix4 } | null>();
    const resolve = async (link: number) => {
      if (cache.has(link)) return cache.get(link)!;
      const name = klz.links[link];
      let res: { pos: THREE.BufferAttribute | THREE.InterleavedBufferAttribute; matrix: THREE.Matrix4 } | null = null;
      const tpl = mission.sceneModel;
      const scenePart = tpl?.parts.find((p) => p.name === name) ?? tpl?.hiddenParts.find((p) => p.name === name);
      if (scenePart) res = { pos: (scenePart.baseLods ?? scenePart.lods)[0].geometry.getAttribute("position"), matrix: scenePart.matrix };
      else {
        const o = mission.scene2.objects.find((x) => x.name === name);
        const wm = mission.objectMatrices.get(name);
        if (o?.model && wm) {
          const mt = await loadModel(`models/${o.model}`);
          const part = mt?.parts[0];
          if (part) res = { pos: part.lods[0].geometry.getAttribute("position"), matrix: wm.clone().multiply(part.matrix) };
        }
      }
      cache.set(link, res);
      return res;
    };

    const tri: number[] = [];
    const v = new THREE.Vector3();
    let skipped = 0;
    for (const f of klz.faces) {
      const r = await resolve(f.link);
      if (!r || f.v.some((i) => i >= r.pos.count)) {
        skipped++;
        continue;
      }
      for (const i of f.v) {
        v.fromBufferAttribute(r.pos, i).applyMatrix4(r.matrix);
        tri.push(v.x, v.y, v.z);
      }
    }
    if (tri.length) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute("position", new THREE.Float32BufferAttribute(tri, 3));
      geo.computeVertexNormals();
      const mesh = new THREE.Mesh(
        geo,
        new THREE.MeshBasicMaterial({ color: 0xff3355, wireframe: true, transparent: true, opacity: 0.35, fog: false, depthWrite: false }),
      );
      g.add(mesh);
    }

    // boxes
    const box: number[] = [];
    const corners = (min: number[], max: number[], m?: THREE.Matrix4) => {
      const c: THREE.Vector3[] = [];
      for (let i = 0; i < 8; i++) {
        const p = new THREE.Vector3(i & 1 ? max[0] : min[0], i & 2 ? max[1] : min[1], i & 4 ? max[2] : min[2]);
        if (m) p.applyMatrix4(m);
        c.push(p);
      }
      for (const [a, b] of [
        [0, 1], [2, 3], [4, 5], [6, 7], [0, 2], [1, 3], [4, 6], [5, 7], [0, 4], [1, 5], [2, 6], [3, 7],
      ]) box.push(c[a].x, c[a].y, c[a].z, c[b].x, c[b].y, c[b].z);
    };
    for (const a of klz.aabbs) corners(a.min, a.max);
    for (const o of klz.obbs) corners(o.min, o.max, new THREE.Matrix4().fromArray(o.transform));
    // spheres / cylinders as rings
    const ring = (cx: number, cy: number, cz: number, r: number) => {
      for (let i = 0; i < 16; i++) {
        const a0 = (i / 16) * Math.PI * 2;
        const a1 = ((i + 1) / 16) * Math.PI * 2;
        box.push(cx + Math.cos(a0) * r, cy, cz + Math.sin(a0) * r, cx + Math.cos(a1) * r, cy, cz + Math.sin(a1) * r);
      }
    };
    for (const s of klz.spheres) ring(s.position[0], s.position[1], s.position[2], s.radius);
    for (const c of klz.cylinders) {
      const r = await resolve(c.link);
      const y = r ? new THREE.Vector3().setFromMatrixPosition(r.matrix).y : 0;
      ring(c.position[0], y, c.position[1], c.radius);
      ring(c.position[0], y + 2, c.position[1], c.radius);
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.Float32BufferAttribute(box, 3));
    g.add(new THREE.LineSegments(geo, overlayMaterial(0xffaa33, 0.8)));
    this.status.collision =
      `${klz.faces.length - skipped} trojúhelníků, ${klz.aabbs.length + klz.obbs.length} boxů, ${klz.cylinders.length} válců` +
      (skipped ? ` (${skipped} trojúhelníků bez vazby)` : "");
  }
}
