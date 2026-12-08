// Mafia 1 (2002) DTA archive reader / extractor.
// Format reference: MafiaHub/MafiaUnity DTALoader.cs (Apache-2.0), hdmaster's research.
// Usage:
//   node tools/dta.ts list <A1.dta>
//   node tools/dta.ts extract <A1.dta> <outDir> [substring filter] [--force]
// Requires Node >= 22.18 (built-in TypeScript type stripping).

import { openSync, readSync, closeSync, mkdirSync, writeFileSync, renameSync, readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";

// [key1, key2] per archive (Mafia 1.0/1.2 retail, Steam/GOG)
export const DTA_KEYS: Record<string, [number, number]> = {
  a0: [0xd8d0a975, 0x467acde0],
  a1: [0x3d98766c, 0xde7009cd],
  a2: [0x82a1c97b, 0x2d5085d4],
  a3: [0x43876fea, 0x900cdba8],
  a4: [0x43876fea, 0x900cdba8],
  a5: [0xdeac5342, 0x760ce652],
  a6: [0x64cd8d0a, 0x4bc97b2d],
  a7: [0xd6fea900, 0xcdb76ce6],
  a8: [0xd8dd8fac, 0x5324ace5],
  a9: [0x6fee6324, 0xacda4783],
  aa: [0x5342760c, 0xedeac652],
  ab: [0xd8d0a975, 0x467acde0],
  ac: [0x43876fea, 0x900cdba8],
};

export interface DtaEntry {
  name: string;
  headerOffset: number;
  dataOffset: number;
  size: number;
  blockCount: number;
  encryptedBlocks: boolean;
}

export class DtaArchive {
  private fd: number;
  private key: Uint8Array;
  entries: DtaEntry[] = [];

  constructor(path: string) {
    const id = basename(path).toLowerCase().replace(/\.dta$/, "");
    const keys = DTA_KEYS[id];
    if (!keys) throw new Error(`Unknown DTA archive ${path} (no key)`);
    const k = new Uint8Array(8);
    const dv = new DataView(k.buffer);
    dv.setUint32(0, keys[1] >>> 0, true); // first dword XOR key2
    dv.setUint32(4, keys[0] >>> 0, true); // second dword XOR key1
    this.key = k;
    this.fd = openSync(path, "r");
    this.readIndex();
  }

  close() {
    closeSync(this.fd);
  }

  private read(offset: number, length: number): Uint8Array {
    const buf = new Uint8Array(length);
    const n = readSync(this.fd, buf, 0, length, offset);
    if (n !== length) throw new Error(`Short read at ${offset}`);
    return buf;
  }

  private decrypt(buf: Uint8Array): Uint8Array {
    const k = this.key;
    for (let i = 0; i < buf.length; i++) buf[i] ^= k[i & 7];
    return buf;
  }

  private readIndex() {
    const magic = new DataView(this.read(0, 4).buffer).getUint32(0, true);
    if (magic !== 0x30445349) throw new Error("Not a DTA file (ISD0 magic missing)");
    const hdr = new DataView(this.decrypt(this.read(4, 16)).buffer);
    const fileCount = hdr.getUint32(0, true);
    const tableOffset = hdr.getUint32(4, true);
    const REC = 28;
    const table = new DataView(this.decrypt(this.read(tableOffset, REC * fileCount)).buffer);
    for (let i = 0; i < fileCount; i++) {
      const headerOffset = table.getUint32(i * REC + 4, true);
      const dataOffset = table.getUint32(i * REC + 8, true);
      const fh = this.decrypt(this.read(headerOffset, 32));
      const fdv = new DataView(fh.buffer);
      const size = fdv.getUint32(16, true);
      const blockCount = fdv.getUint32(20, true);
      const nameLen = fh[24];
      const flags0 = fh[25];
      const name = Buffer.from(this.decrypt(this.read(headerOffset + 32, nameLen)))
        .toString("latin1")
        .replace(/\0+$/, "")
        .replace(/\\/g, "/");
      this.entries.push({ name, headerOffset, dataOffset, size, blockCount, encryptedBlocks: (flags0 & 0x80) !== 0 });
    }
  }

  find(name: string): DtaEntry | undefined {
    const n = name.toLowerCase().replace(/\\/g, "/");
    return this.entries.find((e) => e.name.toLowerCase() === n);
  }

  extract(e: DtaEntry): Uint8Array {
    const out = new Uint8Array(e.size);
    let outPos = 0;
    let pos = e.dataOffset;
    for (let b = 0; b < e.blockCount; b++) {
      const blockSize = new DataView(this.read(pos, 4).buffer).getUint32(0, true) & 0xffff;
      pos += 4;
      const block = this.read(pos, blockSize);
      pos += blockSize;
      if (e.encryptedBlocks) this.decrypt(block);
      const type = block[0];
      const payload = block.subarray(1);
      if (type === 0) {
        out.set(payload.subarray(0, Math.min(payload.length, out.length - outPos)), outPos);
        outPos += payload.length;
      } else if (type === 1) {
        outPos = lzssDecompress(payload, out, outPos);
      } else {
        // DPCM-compressed audio (types 8..32) – not needed for the map viewer
        throw new Error(`Unsupported block type ${type} in ${e.name}`);
      }
    }
    return out;
  }
}

/** LZSS + RLE variant used by DTA blocks. Writes into `out` starting at `o`, returns new position. */
function lzssDecompress(src: Uint8Array, out: Uint8Array, o: number): number {
  let p = 0;
  const len = src.length;
  while (p < len) {
    let value = (src[p] << 8) | src[p + 1];
    p += 2;
    if (value === 0) {
      const n = Math.min(len - p, 16);
      for (let j = 0; j < n; j++) out[o++] = src[p + j];
      p += n;
      continue;
    }
    for (let i = 0; i < 16 && p < len; i++, value <<= 1) {
      if (value & 0x8000) {
        const offset = (src[p] << 4) | (src[p + 1] >> 4);
        let n = src[p + 1] & 0x0f;
        if (offset === 0) {
          n = ((n << 8) | src[p + 2]) + 16;
          const v = src[p + 3];
          for (let j = 0; j < n; j++) out[o++] = v;
          p += 4;
        } else {
          n += 3;
          for (let j = 0; j < n; j++) {
            out[o] = out[o - offset];
            o++;
          }
          p += 2;
        }
      } else {
        out[o++] = src[p++];
      }
    }
  }
  return o;
}

// ---- CLI ----
const dirCache = new Map<string, Set<string>>();
function existing(dir: string): Set<string> {
  let set = dirCache.get(dir);
  if (!set) {
    try {
      set = new Set(readdirSync(dir));
    } catch {
      set = new Set();
    }
    dirCache.set(dir, set);
  }
  return set;
}

export function extractArchive(archivePath: string, outDir: string, filter?: string, force = false): number {
  const dta = new DtaArchive(archivePath);
  const f = filter?.toLowerCase();
  let count = 0;
  let failed = 0;
  for (const e of dta.entries) {
    if (f && !e.name.toLowerCase().includes(f)) continue;
    const target = join(outDir, e.name.toLowerCase());
    try {
      if (!force && existing(dirname(target)).has(basename(target))) continue; // already extracted
      const data = dta.extract(e);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target + ".part", data);
      renameSync(target + ".part", target); // atomic: an interrupted run never leaves a half file
      existing(dirname(target)).add(basename(target));
      count++;
    } catch (err) {
      failed++;
      console.error(`skip ${e.name}: ${(err as Error).message}`);
    }
  }
  dta.close();
  console.log(`${basename(archivePath)}: extracted ${count} files${failed ? `, skipped ${failed}` : ""} -> ${outDir}`);
  return count;
}

function main(argv: string[]) {
  const force = argv.includes("--force");
  argv = argv.filter((a) => a !== "--force");
  const [cmd, archivePath, outDir, filter] = argv;
  if (!cmd || !archivePath) {
    console.log("usage: node tools/dta.ts list <X.dta> | extract <X.dta> <outDir> [filter]");
    process.exit(1);
  }
  if (cmd === "list") {
    const dta = new DtaArchive(archivePath);
    for (const e of dta.entries) console.log(`${String(e.size).padStart(10)}  ${e.name}`);
    console.error(`${dta.entries.length} files`);
    dta.close();
  } else if (cmd === "extract") {
    if (!outDir) throw new Error("missing outDir");
    extractArchive(archivePath, outDir, filter, force);
  }
}

if (process.argv[1]?.replace(/\\/g, "/").endsWith("tools/dta.ts")) {
  main(process.argv.slice(2));
}
