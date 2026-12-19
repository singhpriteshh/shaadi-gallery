/**
 * Client-side face matching built on @vladmandic/human.
 *
 * How it works
 *  - The gallery is indexed offline (scripts/generate-face-descriptors.mjs). Each
 *    face embedding is mean-centered, L2-normalised and stored as int8.
 *  - In the browser we embed the user's face with the *same* model + config,
 *    apply the same centering, and take cosine similarity against every face.
 *
 * Centering matters: raw faceres embeddings are all-positive, so un-centered
 * cosine similarity is ~0.4 even for strangers and no threshold separates people.
 */

export interface MatchResult {
  publicId: string;
  event: string;
  /** cosine similarity of the best-matching face in the photo (higher = better) */
  score: number;
  confidence: "high" | "possible";
}

export interface FaceQuality {
  /** face size relative to the shorter side of the image */
  size: number;
  faceCount: number;
}

interface IndexFace {
  v: Float32Array; // unit-length, centered
  s: number; // relative face size in the gallery photo
}

interface FaceIndex {
  dim: number;
  mean: Float32Array;
  photos: Map<string, IndexFace[]>;
}

/** Calibrated on score distributions of real gallery faces: strangers cluster below ~0.40, same person above ~0.45. */
export const THRESHOLDS = { high: 0.5, possible: 0.42 };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let human: any = null;
let loading: Promise<void> | null = null;
let indexPromise: Promise<FaceIndex> | null = null;

export function loadModels(): Promise<void> {
  if (human) return Promise.resolve();
  if (loading) return loading;

  loading = (async () => {
    const { Human } = await import("@vladmandic/human");
    const config = {
      modelBasePath: "/models/",
      backend: "webgl" as const,
      cacheSensitivity: 0,
      face: {
        enabled: true,
        detector: { enabled: true, rotation: true, maxDetected: 10, minConfidence: 0.4, return: false },
        mesh: { enabled: true }, // landmarks => aligned crop => far better embeddings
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
    };
    const h = new Human(config);
    await h.load();
    try {
      await h.warmup();
    } catch {
      /* warmup is best-effort */
    }
    human = h;
  })().catch((e) => {
    loading = null;
    throw e;
  });

  return loading;
}

type Source = HTMLCanvasElement | HTMLVideoElement | HTMLImageElement | ImageBitmap;

/**
 * Embed the most prominent face in the image. Returns null if no face is found.
 */
export async function extractDescriptor(
  input: Source
): Promise<{ embedding: Float32Array; quality: FaceQuality } | null> {
  if (!human) throw new Error("Models not loaded");
  const result = await human.detect(input);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const faces = (result.face || []).filter((f: any) => f.embedding?.length && f.box);
  if (!faces.length) return null;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const area = (f: any) => f.box[2] * f.box[3];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const best = faces.reduce((a: any, b: any) => (area(b) > area(a) ? b : a));

  const w = "videoWidth" in input ? input.videoWidth : input.width;
  const h = "videoHeight" in input ? input.videoHeight : input.height;
  return {
    embedding: Float32Array.from(best.embedding),
    quality: { size: Math.min(best.box[2], best.box[3]) / Math.min(w, h), faceCount: faces.length },
  };
}

/** Average several embeddings of the same person (more robust than one shot). */
export function averageDescriptors(list: Float32Array[]): Float32Array {
  const out = new Float32Array(list[0].length);
  for (const e of list) for (let i = 0; i < out.length; i++) out[i] += e[i] / list.length;
  return out;
}

function normalise(v: Float32Array): Float32Array {
  let n = 0;
  for (let i = 0; i < v.length; i++) n += v[i] * v[i];
  n = Math.sqrt(n) || 1;
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; i++) out[i] = v[i] / n;
  return out;
}

async function buildIndex(): Promise<FaceIndex> {
  const res = await fetch("/face-index.json");
  if (!res.ok) throw new Error("Failed to load face index");
  const raw = await res.json();
  const dim: number = raw.dim;
  const photos = new Map<string, IndexFace[]>();

  for (const [id, faces] of Object.entries(raw.photos as Record<string, { d: string; m: number; s: number }[]>)) {
    photos.set(
      id,
      faces.map((f) => {
        const bin = atob(f.d);
        const v = new Float32Array(dim);
        for (let i = 0; i < dim; i++) {
          const b = bin.charCodeAt(i);
          v[i] = ((b > 127 ? b - 256 : b) / 127) * f.m;
        }
        return { v, s: f.s };
      })
    );
  }
  return { dim, mean: Float32Array.from(raw.mean), photos };
}

export function loadIndex(): Promise<FaceIndex> {
  if (!indexPromise) {
    indexPromise = buildIndex().catch((e) => {
      indexPromise = null;
      throw e;
    });
  }
  return indexPromise;
}

/**
 * Find gallery photos containing the given face.
 */
export function findMatches(embedding: Float32Array, index: FaceIndex): MatchResult[] {
  const q = new Float32Array(embedding.length);
  for (let i = 0; i < q.length; i++) q[i] = embedding[i] - index.mean[i];
  const query = normalise(q);

  const results: MatchResult[] = [];
  for (const [publicId, faces] of index.photos) {
    let best = -1;
    for (const f of faces) {
      let dot = 0;
      for (let i = 0; i < query.length; i++) dot += query[i] * f.v[i];
      // Very small background faces give noisy embeddings — demand a bit more.
      const adjusted = f.s < 0.06 ? dot - 0.04 : dot;
      if (adjusted > best) best = adjusted;
    }
    if (best >= THRESHOLDS.possible) {
      const parts = publicId.split("/");
      results.push({
        publicId,
        event: parts.length >= 2 ? parts[parts.length - 2] : "unknown",
        score: best,
        confidence: best >= THRESHOLDS.high ? "high" : "possible",
      });
    }
  }
  return results.sort((a, b) => b.score - a.score);
}
