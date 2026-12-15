// Directed lane graphs the ambient vehicles drive on (mission space).
//   cars:   road.bin – crossroads + waypoint chains (road centre lines), right-hand traffic
//   trams:  check.bin points of type 4 / 8 with their single forward link (type 4) – the rails of the
//           trams and the elevated railway (6 closed loops in FREERIDE); type 8 = tram stop
import * as THREE from "three";
import type { CheckPoint, RoadData } from "../formats/navigation.ts";

export interface LaneNet {
  pos: THREE.Vector3[];
  next: number[][];
  /** tram stop (rails only) */
  stop: boolean[];
  /** speed limit in m/s, if the data has one */
  speed: number[];
  /** crossroad (road.bin index) the lane ends at, -1 inside a lane – where cars wait at red */
  gate: number[];
}

const LANE_OFFSET = 2.2; // m right of the road centre line
const JUNCTION_TRIM = 6; // m – lanes end before the crossroad centre, turns cut across it

export function railNet(pts: CheckPoint[]): LaneNet {
  const net: LaneNet = { pos: [], next: [], stop: [], speed: [], gate: [] };
  const index = new Map<number, number>();
  const isRail = (p?: CheckPoint) => !!p && ((p.type & 0xff) === 4 || (p.type & 0xff) === 8);
  pts.forEach((p, i) => {
    if (!isRail(p)) return;
    index.set(i, net.pos.length);
    net.pos.push(new THREE.Vector3(...p.position));
    net.stop.push((p.type & 0xff) === 8);
    net.speed.push(0);
    net.gate.push(-1);
    net.next.push([]);
  });
  pts.forEach((p, i) => {
    const k = index.get(i);
    if (k === undefined) return;
    for (const l of p.links) if (l.type === 4 && isRail(pts[l.target])) net.next[k].push(index.get(l.target)!);
  });
  return net;
}

export function roadNet(road: RoadData): LaneNet {
  const { crossroads: cr, waypoints: wp } = road;
  const isWp = (v: number) => (v & 0x8000) !== 0 && (v & 0x7fff) < wp.length;
  const isCr = (v: number) => (v & 0x8000) === 0 && v < cr.length;
  // 1. chains crossroad → waypoints → crossroad
  const chains: { a: number; b: number; pts: THREE.Vector3[]; speed: number }[] = [];
  const pairKey = (a: number, b: number) => (a < b ? `${a}-${b}` : `${b}-${a}`);
  const linked = new Set<string>();
  const usedWp = new Set<number>();
  for (let i = 0; i < wp.length; i++) {
    if (!isCr(wp[i].prev) || usedWp.has(i)) continue;
    const a = wp[i].prev;
    const pts = [new THREE.Vector3(...cr[a].position)];
    let j = i;
    let speed = 0;
    let b = -1;
    for (let guard = 0; guard < 2000; guard++) {
      usedWp.add(j);
      pts.push(new THREE.Vector3(...wp[j].position));
      speed = Math.max(speed, wp[j].speed);
      const n = wp[j].next;
      if (isWp(n) && !usedWp.has(n & 0x7fff)) j = n & 0x7fff;
      else {
        if (isCr(n)) b = n;
        break;
      }
    }
    if (b < 0) continue;
    pts.push(new THREE.Vector3(...cr[b].position));
    chains.push({ a, b, pts, speed });
    linked.add(pairKey(a, b));
  }
  // 2. straight roads between neighbouring crossroads without waypoints
  for (let a = 0; a < cr.length; a++) {
    for (const arm of cr[a].arms) {
      const key = pairKey(a, arm.target);
      if (linked.has(key) || arm.target === a) continue;
      linked.add(key);
      chains.push({ a, b: arm.target, pts: [new THREE.Vector3(...cr[a].position), new THREE.Vector3(...cr[arm.target].position)], speed: cr[a].speed });
    }
  }

  // 3. two directed lanes per chain, offset to the right
  const net: LaneNet = { pos: [], next: [], stop: [], speed: [], gate: [] };
  interface Lane {
    from: number; // crossroad
    to: number;
    first: number; // node indices
    last: number;
    chain: number;
  }
  const lanes: Lane[] = [];
  const right = new THREE.Vector3();
  const addLane = (pts: THREE.Vector3[], from: number, to: number, chain: number, speed: number) => {
    const n = pts.length;
    const out: THREE.Vector3[] = [];
    for (let k = 0; k < n; k++) {
      // averaged direction of the neighbouring segments
      const p0 = pts[Math.max(0, k - 1)];
      const p1 = pts[Math.min(n - 1, k + 1)];
      const dx = p1.x - p0.x;
      const dz = p1.z - p0.z;
      const len = Math.hypot(dx, dz) || 1;
      right.set(dz / len, 0, -dx / len); // Mafia space is left-handed: +x is right of +z
      out.push(pts[k].clone().addScaledVector(right, LANE_OFFSET));
    }
    // pull the ends back from the crossroad centres
    const trim = (end: number, inner: number) => {
      const d = out[inner].distanceTo(out[end]);
      if (d > 0.1) out[end].lerp(out[inner], Math.min(JUNCTION_TRIM, d * 0.35) / d);
    };
    trim(0, 1);
    trim(n - 1, n - 2);
    const first = net.pos.length;
    for (let k = 0; k < n; k++) {
      net.pos.push(out[k]);
      net.next.push(k + 1 < n ? [first + k + 1] : []);
      net.stop.push(false);
      net.speed.push(speed);
      net.gate.push(k === n - 1 ? to : -1);
    }
    lanes.push({ from, to, first, last: first + n - 1, chain });
  };
  chains.forEach((c, i) => {
    if (c.pts.length < 2) return;
    addLane(c.pts, c.a, c.b, i, c.speed);
    addLane([...c.pts].reverse(), c.b, c.a, i, c.speed);
  });
  // 4. junctions: the end of every lane continues into the lanes leaving that crossroad
  const leaving = new Map<number, Lane[]>();
  for (const l of lanes) {
    let list = leaving.get(l.from);
    if (!list) leaving.set(l.from, (list = []));
    list.push(l);
  }
  for (const l of lanes) {
    const out = leaving.get(l.to) ?? [];
    const onward = out.filter((o) => o.chain !== l.chain);
    net.next[l.last] = (onward.length ? onward : out).map((o) => o.first); // dead end → turn around
  }
  return net;
}
