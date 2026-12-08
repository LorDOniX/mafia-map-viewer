// glTF (.glb) export of whatever is under `root` — for the user's own local use only;
// the game assets stay copyrighted, so the file is only offered as a browser download.
import * as THREE from "three";
import { GLTFExporter } from "three/examples/jsm/exporters/GLTFExporter.js";
import { loadRawTexture } from "./assets.ts";

export async function exportGlb(root: THREE.Object3D, fileName: string): Promise<void> {
  root.updateMatrixWorld(true);
  // export a copy with world transforms baked, so the left-handed flip (scale.z = -1) does not
  // end up as a negative node scale that some tools mis-handle
  const out = new THREE.Group();
  out.name = fileName;
  const flip = new THREE.Matrix4();
  const meshes: { mesh: THREE.Mesh; geo: THREE.BufferGeometry }[] = [];
  root.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh) return;
    const geo = mesh.geometry.clone();
    // de-interleave (exporter-friendly) and bake the world transform
    for (const k of Object.keys(geo.attributes)) {
      const a = geo.attributes[k];
      if (!(a as THREE.InterleavedBufferAttribute).isInterleavedBufferAttribute) continue;
      const flat = new Float32Array(a.count * a.itemSize);
      for (let i = 0; i < a.count; i++) for (let c = 0; c < a.itemSize; c++) flat[i * a.itemSize + c] = a.getComponent(i, c);
      geo.setAttribute(k, new THREE.BufferAttribute(flat, a.itemSize));
    }
    flip.copy(mesh.matrixWorld);
    geo.applyMatrix4(flip);
    if (flip.determinant() < 0 && geo.index) {
      const idx = geo.index.array as Uint16Array;
      for (let i = 0; i < idx.length; i += 3) [idx[i + 1], idx[i + 2]] = [idx[i + 2], idx[i + 1]];
      geo.index.needsUpdate = true;
    }
    meshes.push({ mesh, geo });
  });
  for (const { mesh, geo } of meshes) {
    const mats = await Promise.all((Array.isArray(mesh.material) ? mesh.material : [mesh.material]).map(toStandard));
    const m = new THREE.Mesh(geo, mats.length === 1 ? mats[0] : mats);
    m.name = mesh.name;
    out.add(m);
  }
  const data = (await new GLTFExporter().parseAsync(out, { binary: true, onlyVisible: false })) as ArrayBuffer;
  const url = URL.createObjectURL(new Blob([data], { type: "model/gltf-binary" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = `${fileName}.glb`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

// GPU-compressed (baked) textures cannot be written to PNG → use the decoded BMP instead
async function exportable(t: THREE.Texture | null, colorKey: boolean): Promise<THREE.Texture | null> {
  if (!t || !(t as THREE.CompressedTexture).isCompressedTexture) return t;
  const raw = await loadRawTexture(t.name, colorKey);
  if (raw) raw.colorSpace = t.colorSpace;
  return raw;
}

const converted = new Map<THREE.Material, Promise<THREE.Material>>();
function toStandard(src: THREE.Material): Promise<THREE.Material> {
  let m = converted.get(src);
  if (!m) converted.set(src, (m = convert(src)));
  return m;
}
async function convert(src: THREE.Material): Promise<THREE.Material> {
  const s = src as THREE.MeshLambertMaterial;
  const colorKey = s.alphaTest > 0;
  const map = await exportable(s.map, colorKey);
  const alphaMap = await exportable(s.alphaMap, false);
  if (alphaMap) alphaMap.colorSpace = THREE.NoColorSpace;
  const std = new THREE.MeshStandardMaterial({
    name: s.name,
    color: s.color,
    map,
    alphaMap,
    transparent: s.transparent,
    opacity: s.opacity,
    alphaTest: s.alphaTest,
    side: s.side,
    roughness: 0.9,
    metalness: 0,
  });
  if (s.emissive && s.emissive.getHex() !== 0) {
    std.emissive.copy(s.emissive);
    std.emissiveMap = map;
  }
  return std;
}
