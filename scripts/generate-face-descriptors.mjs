#!/usr/bin/env node
/**
 * Builds the face index used by "Find My Photos".
 *
 * For every gallery photo: download, detect faces (with landmark alignment),
 * compute embeddings, then post-process the whole set:
 *   - subtract the gallery mean embedding (embeddings are all-positive, so raw
 *     cosine similarity is high for *everyone* — centering fixes that)
 *   - L2-normalise, quantise to int8, base64 encode (≈8x smaller than JSON floats)
 *
 * Output: public/face-index.json  (served statically + CDN cached)
 * Raw embeddings are cached in scripts/.face-cache.json so reruns resume.
 *
 * Usage: npm run generate:faces
 */
import H from "@vladmandic/human";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const Human = H.Human || H.default?.Human || H;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLOUD_NAME = "dwcrdvkzz";
const CONCURRENCY = 3;
const PHOTO_WIDTH = 1280;
const MIN_FACE_PX = 40; // ignore specks in the background
const CACHE = path.join(ROOT, "scripts", ".face-cache.json");
const OUT = path.join(ROOT, "public", "face-index.json");
const VERSION = 2;

const url = (id) =>
  `https://res.cloudinary.com/${CLOUD_NAME}/image/upload/f_jpg,q_90,w_${PHOTO_WIDTH}/${id}`;

const human = new Human({
  modelBasePath: `file://${path.join(ROOT, "public", "models")}/`,
  backend: "tensorflow",
  cacheSensitivity: 0,
  face: {
    enabled: true,
    detector: { enabled: true, rotation: true, maxDetected: 40, minConfidence: 0.4, return: false },
    mesh: { enabled: true },
    iris: { enabled: false },
    emotion: { enabled: false },
    description: { enabled: true },
    antispoof: { enabled: false },
    liveness: { enabled: false },
  },
  body: { enabled: false },
  hand: { enabled: false },
  gesture: { enabled: false },
  segmentation: { enabled: false },
  object: { enabled: false },
});

async function fetchBuf(u, tries = 3) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(u);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return Buffer.from(await r.arrayBuffer());
    } catch (e) {
      if (i === tries - 1) throw e;
      await new Promise((r) => setTimeout(r, 800 * (i + 1)));
    }
  }
}

async function processPhoto(id) {
  try {
    const buf = await fetchBuf(url(id));
    const tensor = human.tf.node.decodeImage(buf, 3);
    const [h, w] = tensor.shape;
    const res = await human.detect(tensor);
    human.tf.dispose(tensor);
    const faces = (res.face || [])
      .filter((f) => f.embedding?.length && f.box && Math.min(f.box[2], f.box[3]) >= MIN_FACE_PX)
      .map((f) => ({
        e: Array.from(f.embedding).map((v) => Math.round(v * 1e5) / 1e5),
        s: +(Math.min(f.box[2], f.box[3]) / Math.min(w, h)).toFixed(3), // relative size
        c: +(f.score ?? 0).toFixed(3),
      }));
    return { id, faces };
  } catch (e) {
    console.error(`\n  ❌ ${id}: ${e.message}`);
    return { id, faces: [], failed: true };
  }
}

function build(raw) {
  const all = Object.values(raw).flat();
  if (!all.length) throw new Error("no faces found");
  const dim = all[0].e.length;
  const mean = new Float64Array(dim);
  for (const f of all) for (let i = 0; i < dim; i++) mean[i] += f.e[i] / all.length;

  const photos = {};
  for (const [id, faces] of Object.entries(raw)) {
    if (!faces.length) continue;
    photos[id] = faces.map((f) => {
      const v = f.e.map((x, i) => x - mean[i]);
      const n = Math.hypot(...v) || 1;
      const u = v.map((x) => x / n);
      const max = Math.max(...u.map(Math.abs)) || 1;
      const q = Buffer.from(Int8Array.from(u.map((x) => Math.round((x / max) * 127))).buffer);
      return { d: q.toString("base64"), m: +max.toFixed(5), s: f.s, c: f.c };
    });
  }
  return { version: VERSION, dim, mean: Array.from(mean, (x) => +x.toFixed(5)), photos };
}

async function main() {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "lib", "cloudinary-manifest.json"), "utf8"));
  const ids = Object.values(manifest).flat();
  console.log(`📸 ${ids.length} photos`);
  await human.load();
  await human.warmup().catch(() => {});

  let raw = {};
  if (fs.existsSync(CACHE)) {
    const c = JSON.parse(fs.readFileSync(CACHE, "utf8"));
    if (c.version === VERSION) raw = c.raw;
  }
  const todo = ids.filter((id) => !(id in raw));
  console.log(`🔍 ${todo.length} to process (${ids.length - todo.length} cached)`);

  let done = 0;
  const t0 = Date.now();
  for (let i = 0; i < todo.length; i += CONCURRENCY) {
    const rs = await Promise.all(todo.slice(i, i + CONCURRENCY).map(processPhoto));
    for (const r of rs) if (!r.failed) raw[r.id] = r.faces;
    done += rs.length;
    const eta = (((Date.now() - t0) / done) * (todo.length - done)) / 1000;
    process.stdout.write(`\r  ${done}/${todo.length}  ~${eta.toFixed(0)}s left  `);
    if (done % 60 < CONCURRENCY) fs.writeFileSync(CACHE, JSON.stringify({ version: VERSION, raw }));
  }
  fs.writeFileSync(CACHE, JSON.stringify({ version: VERSION, raw }));

  const index = build(raw);
  fs.writeFileSync(OUT, JSON.stringify(index));
  const faces = Object.values(index.photos).flat().length;
  console.log(`\n💾 ${OUT} ${(fs.statSync(OUT).size / 1e6).toFixed(2)} MB — ${Object.keys(index.photos).length} photos, ${faces} faces`);
}
main();
