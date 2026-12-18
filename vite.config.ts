import { defineConfig, type Plugin } from "vite";
import { existsSync, readdirSync, statSync, createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

// Where the game data lives.
//   * prepared data (npm run data → <game>/viewer-data with manifest.json): used exclusively
//   * otherwise, search order (first hit wins): loose files in the game folder (maps/, models/,
//     missions/ – the game itself prefers these), then files extracted from the DTA archives
const GAME_DIR = resolve(process.env.MAFIA_DIR ?? "..");
const DATA_DIR = resolve(process.env.MAFIA_DATA ?? join(GAME_DIR, "viewer-data"));
const PREPARED = existsSync(join(DATA_DIR, "manifest.json"));
const EXTRACTED_DIR = resolve(process.env.MAFIA_EXTRACTED ?? join(GAME_DIR, "extracted"));
const ROOTS = PREPARED ? [DATA_DIR] : [GAME_DIR, EXTRACTED_DIR];
// GPU-ready textures (.btx): inside viewer-data, or the older separate `baked/` folder
const BAKED_DIR = PREPARED ? DATA_DIR : resolve(process.env.MAFIA_BAKED ?? join(GAME_DIR, "baked"));

/** Case-insensitive file lookup with a directory listing cache. */
const dirCache = new Map<string, Map<string, string>>();
function listDir(dir: string): Map<string, string> {
  let m = dirCache.get(dir);
  if (!m) {
    m = new Map();
    try {
      for (const name of readdirSync(dir)) m.set(name.toLowerCase(), name);
    } catch {
      /* missing dir */
    }
    dirCache.set(dir, m);
  }
  return m;
}
function resolveCaseInsensitive(root: string, relPath: string): string | null {
  let cur = root;
  for (const part of relPath.split("/").filter(Boolean)) {
    if (part === "..") return null;
    const real = listDir(cur).get(part.toLowerCase());
    if (!real) return null;
    cur = join(cur, real);
  }
  return cur;
}
function findGameFile(relPath: string): string | null {
  // virtual "orig/<path>": the file from the DTA archives (unmodded game), else the normal one
  const orig = /^orig\/(.+)$/i.exec(relPath);
  if (orig) {
    const p = resolveCaseInsensitive(EXTRACTED_DIR, orig[1]);
    if (p && statSync(p).isFile()) return p;
    relPath = orig[1];
  }
  // virtual "tex/<colorKey 0|1>/<name>": baked texture when available (non-empty), else the original
  const tex = /^tex\/([01])\/(.+)$/i.exec(relPath);
  if (tex) {
    // bake writes lower-case names; no directory cache here, so a running bake is picked up live
    const name = tex[2].toLowerCase();
    if (!name.includes("..")) {
      const baked = join(BAKED_DIR, "maps", `${name}${tex[1] === "1" ? ".ck" : ""}.btx`);
      try {
        if (statSync(baked).size > 0) return baked;
      } catch {
        /* not baked */
      }
    }
    relPath = `maps/${tex[2]}`;
  }
  for (const root of ROOTS) {
    const p = resolveCaseInsensitive(root, relPath);
    if (p && statSync(p).isFile()) return p;
  }
  // files written after the directory listing was cached (npm run data while the server runs, e.g. colorkeys.json)
  if (!relPath.split("/").includes(".."))
    for (const root of ROOTS) {
      const p = join(root, relPath);
      try {
        if (statSync(p).isFile()) return p;
      } catch {
        /* missing */
      }
    }
  return null;
}

function gameData(): Plugin {
  return {
    name: "mafia-game-data",
    configureServer(server) {
      if (PREPARED) server.config.logger.info(`  Mafia data: ${DATA_DIR} (připravená – npm run data)`);
      else {
        server.config.logger.info(`  Mafia data: ${ROOTS.filter(existsSync).join("  |  ")}`);
        server.config.logger.info(`  Tip: npm run data připraví data pro rychlejší načítání (${DATA_DIR})`);
      }
      server.middlewares.use((req, res, next) => {
        let url: string;
        try {
          url = decodeURIComponent((req.url ?? "").split("?")[0]);
        } catch {
          return next();
        }
        if (url === "/game-api/missions") {
          const set = new Set<string>();
          for (const root of ROOTS) {
            const dir = resolveCaseInsensitive(root, "missions");
            if (!dir) continue;
            for (const [lower, real] of listDir(dir)) {
              if (listDir(join(dir, real)).has("scene2.bin")) set.add(lower);
            }
          }
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify([...set].sort()));
          return;
        }
        if (url === "/game-api/bundle" && req.method === "POST") {
          // many files in one response (the browser allows only ~6 parallel requests per host):
          // body = JSON list of paths; response = u32 count, then per file u32 size (0xffffffff = missing) + bytes
          const chunks: Buffer[] = [];
          req.on("data", (c: Buffer) => chunks.push(c));
          req.on("end", async () => {
            let paths: string[] = [];
            try {
              paths = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            } catch {
              res.statusCode = 400;
              return res.end("bad request");
            }
            const files = await Promise.all(
              paths.map(async (p) => {
                const f = findGameFile(String(p));
                return f ? readFile(f).catch(() => null) : null;
              }),
            );
            const head = Buffer.alloc(4 + 4 * files.length);
            head.writeUInt32LE(files.length, 0);
            files.forEach((f, i) => head.writeUInt32LE(f ? f.length : 0xffffffff, 4 + 4 * i));
            res.setHeader("Content-Type", "application/octet-stream");
            res.end(Buffer.concat([head, ...files.flatMap((f) => (f ? [f] : []))]));
          });
          return;
        }
        if (url === "/game-api/music") {
          // sounds/music/*.ogg (AB.dta) for the music picker
          const set = new Set<string>();
          for (const root of ROOTS) {
            const dir = resolveCaseInsensitive(root, "sounds/music");
            if (dir) for (const lower of listDir(dir).keys()) if (lower.endsWith(".ogg")) set.add(lower);
          }
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify([...set].sort()));
          return;
        }
        if (url === "/game-api/models") {
          // every .4ds model (loose files win over extracted ones), with its size in bytes
          const models = new Map<string, number>();
          for (const root of ROOTS) {
            const dir = resolveCaseInsensitive(root, "models");
            if (!dir) continue;
            for (const [lower, real] of listDir(dir)) {
              if (!lower.endsWith(".4ds") || models.has(lower)) continue;
              try {
                models.set(lower, statSync(join(dir, real)).size);
              } catch {
                /* unreadable */
              }
            }
          }
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify([...models].sort((a, b) => a[0].localeCompare(b[0]))));
          return;
        }
        if (url.startsWith("/game/")) {
          const file = findGameFile(url.slice("/game/".length));
          if (!file) {
            res.statusCode = 404;
            res.end("not found");
            return;
          }
          const size = statSync(file).size;
          res.setHeader("Content-Type", /\.ogg$/i.test(file) ? "audio/ogg" : /\.wav$/i.test(file) ? "audio/wav" : "application/octet-stream");
          res.setHeader("Cache-Control", "max-age=3600");
          res.setHeader("Accept-Ranges", "bytes");
          // byte ranges: <audio> streams music and seeks (loop) with them
          const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
          if (range && (range[1] || range[2])) {
            let start = range[1] ? Number(range[1]) : size - Number(range[2]);
            let end = range[1] && range[2] ? Number(range[2]) : size - 1;
            start = Math.max(0, start);
            end = Math.min(end, size - 1);
            if (start > end) {
              res.statusCode = 416;
              res.setHeader("Content-Range", `bytes */${size}`);
              return res.end();
            }
            res.statusCode = 206;
            res.setHeader("Content-Range", `bytes ${start}-${end}/${size}`);
            res.setHeader("Content-Length", String(end - start + 1));
            createReadStream(file, { start, end }).pipe(res);
            return;
          }
          res.setHeader("Content-Length", String(size));
          createReadStream(file).pipe(res);
          return;
        }
        next();
      });
    },
  };
}

export default defineConfig({
  plugins: [gameData()],
  server: { port: 5173, open: true },
  build: {
    rollupOptions: { input: { main: resolve(import.meta.dirname, "index.html"), models: resolve(import.meta.dirname, "models.html") } },
  },
});
