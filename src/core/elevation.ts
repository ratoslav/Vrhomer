import type { GraphNode } from '../types';
import { loadTerrainTileBlob, saveTerrainTileBlob } from './storage';

/**
 * Mapterhorn Terrarium WebP (512x512, z14 -> ~3,5 m / piksel!):
 * - Slovenija: uradni ARSO 1 m LiDAR DMR (goli teren — brez stavb in dreves!)
 * - Italija: uradni INGV TINITALY 10 m DTM (+ 2,5–5 m severna Italija)
 * - Avstrija: BEV 1 m LiDAR DGM
 * - Hrvaška: Copernicus GLO-30
 * Rezerva: AWS Terrain Terrarium (256x256, z13) in Open-Meteo.
 */
const MAPTERHORN_ZOOM = 14;
const MAPTERHORN_BASE = 'https://tiles.mapterhorn.com';
const AWS_FALLBACK_ZOOM = 13;
const AWS_FALLBACK_BASE = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium';
const OPEN_METEO_URL = 'https://api.open-meteo.com/v1/elevation';

interface DecodedDemTile {
  size: number; // 512 za Mapterhorn, 256 za AWS
  data: Float32Array;
}

const decodedCache = new Map<string, DecodedDemTile>();
const inflightTiles = new Map<string, Promise<DecodedDemTile | null>>();
const MAX_RAM_TILES = 36;

function latLonToTileCoords(
  lat: number,
  lon: number,
  zoom: number
): { tx: number; ty: number; u: number; v: number } {
  const n = 1 << zoom;
  const latRad = (lat * Math.PI) / 180;
  const xFloat = ((lon + 180) / 360) * n;
  const yFloat =
    ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n;

  const tx = Math.floor(xFloat);
  const ty = Math.floor(yFloat);
  return { tx, ty, u: xFloat - tx, v: yFloat - ty };
}

async function decodeTerrariumBlob(blob: Blob): Promise<DecodedDemTile> {
  const bitmap = await createImageBitmap(blob);
  const size = bitmap.width; // 512 za Mapterhorn WebP ali 256 za AWS PNG
  const canvas =
    typeof OffscreenCanvas !== 'undefined'
      ? new OffscreenCanvas(size, size)
      : (() => {
          const c = document.createElement('canvas');
          c.width = size;
          c.height = size;
          return c;
        })();

  const ctx = canvas.getContext('2d') as
    | CanvasRenderingContext2D
    | OffscreenCanvasRenderingContext2D
    | null;
  if (!ctx) throw new Error('Canvas 2D za branje višine ni na voljo.');

  ctx.drawImage(bitmap, 0, 0, size, size);
  bitmap.close();

  const imgData = ctx.getImageData(0, 0, size, size).data;
  const eles = new Float32Array(size * size);

  for (let i = 0, p = 0; i < eles.length; i++, p += 4) {
    const r = imgData[p];
    const g = imgData[p + 1];
    const b = imgData[p + 2];
    eles[i] = r * 256 + g + b / 256 - 32768;
  }

  return { size, data: eles };
}

async function getDemTile(
  source: 'mh' | 'aws',
  z: number,
  tx: number,
  ty: number,
  signal?: AbortSignal
): Promise<DecodedDemTile | null> {
  const key = `${source}/${z}/${tx}/${ty}`;
  const mem = decodedCache.get(key);
  if (mem) return mem;

  const existing = inflightTiles.get(key);
  if (existing) return existing;

  const work = (async (): Promise<DecodedDemTile | null> => {
    try {
      let blob = await loadTerrainTileBlob(key).catch(() => null);

      if (!blob) {
        if (!navigator.onLine) return null;
        const url =
          source === 'mh'
            ? `${MAPTERHORN_BASE}/${z}/${tx}/${ty}.webp`
            : `${AWS_FALLBACK_BASE}/${z}/${tx}/${ty}.png`;
        try {
          const res = await fetch(url, { signal });
          if (res.ok) {
            blob = await res.blob();
            void saveTerrainTileBlob(key, blob).catch(() => {});
          }
        } catch (err) {
          if (signal?.aborted) throw err;
        }
      }

      if (!blob) return null;

      const decoded = await decodeTerrariumBlob(blob);
      decodedCache.set(key, decoded);
      if (decodedCache.size > MAX_RAM_TILES) {
        const oldest = decodedCache.keys().next().value;
        if (oldest) decodedCache.delete(oldest);
      }
      return decoded;
    } finally {
      inflightTiles.delete(key);
    }
  })();

  inflightTiles.set(key, work);
  return work;
}

function sampleBilinear(tile: DecodedDemTile, u: number, v: number): number {
  const s = tile.size;
  const x = Math.max(0, Math.min(s - 1.0001, u * s));
  const y = Math.max(0, Math.min(s - 1.0001, v * s));
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const x1 = Math.min(s - 1, x0 + 1);
  const y1 = Math.min(s - 1, y0 + 1);
  const fx = x - x0;
  const fy = y - y0;

  const d = tile.data;
  const e00 = d[y0 * s + x0];
  const e01 = d[y0 * s + x1];
  const e10 = d[y1 * s + x0];
  const e11 = d[y1 * s + x1];

  const top = e00 + (e01 - e00) * fx;
  const bot = e10 + (e11 - e10) * fx;
  return top + (bot - top) * fy;
}

async function fallbackOpenMeteo(
  nodes: GraphNode[],
  onProgress: (percent: number, done: number, total: number) => void,
  signal?: AbortSignal
): Promise<void> {
  const total = nodes.length;
  const batchSize = 100;
  for (let i = 0; i < total; i += batchSize) {
    if (signal?.aborted) throw new Error('Prenos je bil preklican.');
    const slice = nodes.slice(i, i + batchSize);
    const lats = slice.map((n) => n.lat.toFixed(5)).join(',');
    const lons = slice.map((n) => n.lon.toFixed(5)).join(',');
    const res = await fetch(
      `${OPEN_METEO_URL}?latitude=${lats}&longitude=${lons}`,
      { signal }
    );
    if (!res.ok) throw new Error(`Open-Meteo HTTP ${res.status}`);
    const data = (await res.json()) as { elevation?: number[] };
    if (Array.isArray(data.elevation)) {
      for (let j = 0; j < slice.length; j++) {
        const val = data.elevation[j];
        if (Number.isFinite(val)) slice[j].ele = val;
      }
    }
    const done = Math.min(total, i + slice.length);
    onProgress(Math.round((done / total) * 100), done, total);
  }
}

/**
 * Visokoločljivo pridobivanje nadmorskih višin golega terena (brez stavb in dreves!):
 * 1) Primarno: Mapterhorn z14 (512x512 WebP, ~3,5 m/px; ARSO 1 m LiDAR v SLO, TINITALY 10 m v IT).
 * 2) Rezerva: AWS Terrain Terrarium z13 (256x256 PNG).
 * 3) Rezerva: Open-Meteo Elevation API.
 */
export async function enrichNodesWithElevation(
  nodes: GraphNode[],
  onProgress: (percent: number, done: number, total: number) => void,
  signal?: AbortSignal
): Promise<void> {
  if (nodes.length === 0) return;

  const byTile = new Map<
    string,
    { tx: number; ty: number; entries: Array<{ idx: number; u: number; v: number }> }
  >();

  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    const tc = latLonToTileCoords(n.lat, n.lon, MAPTERHORN_ZOOM);
    const key = `${tc.tx}/${tc.ty}`;
    let group = byTile.get(key);
    if (!group) {
      group = { tx: tc.tx, ty: tc.ty, entries: [] };
      byTile.set(key, group);
    }
    group.entries.push({ idx: i, u: tc.u, v: tc.v });
  }

  const groups = Array.from(byTile.values());
  const totalTiles = groups.length;
  let loadedTiles = 0;
  const missingIndices: number[] = [];

  const concurrency = 4;
  for (let i = 0; i < totalTiles; i += concurrency) {
    if (signal?.aborted) throw new Error('Prenos je bil preklican.');
    const chunk = groups.slice(i, i + concurrency);

    await Promise.all(
      chunk.map(async (g) => {
        const tile = await getDemTile('mh', MAPTERHORN_ZOOM, g.tx, g.ty, signal);
        if (tile) {
          for (const entry of g.entries) {
            nodes[entry.idx].ele = sampleBilinear(tile, entry.u, entry.v);
          }
        } else {
          for (const entry of g.entries) {
            missingIndices.push(entry.idx);
          }
        }
        loadedTiles++;
        onProgress(
          Math.round((loadedTiles / totalTiles) * 100),
          loadedTiles,
          totalTiles
        );
      })
    );
  }

  // Rezerva 1: AWS Terrarium z13 za morebitne manjkajoče ploščice
  if (missingIndices.length > 0 && navigator.onLine) {
    const stillMissing: number[] = [];
    const awsGroups = new Map<
      string,
      { tx: number; ty: number; entries: Array<{ idx: number; u: number; v: number }> }
    >();
    for (const idx of missingIndices) {
      const n = nodes[idx];
      const tc = latLonToTileCoords(n.lat, n.lon, AWS_FALLBACK_ZOOM);
      const key = `${tc.tx}/${tc.ty}`;
      let g = awsGroups.get(key);
      if (!g) {
        g = { tx: tc.tx, ty: tc.ty, entries: [] };
        awsGroups.set(key, g);
      }
      g.entries.push({ idx, u: tc.u, v: tc.v });
    }
    for (const g of awsGroups.values()) {
      const tile = await getDemTile('aws', AWS_FALLBACK_ZOOM, g.tx, g.ty, signal);
      if (tile) {
        for (const e of g.entries) nodes[e.idx].ele = sampleBilinear(tile, e.u, e.v);
      } else {
        for (const e of g.entries) stillMissing.push(e.idx);
      }
    }

    // Rezerva 2: Open-Meteo
    if (stillMissing.length > 0 && stillMissing.length <= 400) {
      try {
        await fallbackOpenMeteo(
          stillMissing.map((idx) => nodes[idx]),
          () => {},
          signal
        );
      } catch {
        // tiho prezri
      }
    }
  }
}
