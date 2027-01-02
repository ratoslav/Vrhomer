import type { GraphNode } from '../types';
import { loadTerrainTileBlob, saveTerrainTileBlob } from './storage';

const TERRARIUM_ZOOM = 13; // ~14 m / piksel v Sloveniji!
const TILE_SIZE = 256;
const TERRARIUM_ENDPOINTS = [
  'https://s3.amazonaws.com/elevation-tiles-prod/terrarium',
  'https://elevation-tiles-prod-eu.s3.eu-central-1.amazonaws.com/terrarium',
];
const OPEN_METEO_URL = 'https://api.open-meteo.com/v1/elevation';

// Predpomnilnik dekodiranih ploščic v RAM-u (Float32Array 256x256 = 256 KB na ploščico)
const decodedCache = new Map<string, Float32Array>();
const inflightTiles = new Map<string, Promise<Float32Array | null>>();
const MAX_RAM_TILES = 48;

function latLonToTileCoords(
  lat: number,
  lon: number,
  zoom: number
): { tx: number; ty: number; px: number; py: number } {
  const n = 1 << zoom;
  const latRad = (lat * Math.PI) / 180;
  const xFloat = ((lon + 180) / 360) * n;
  const yFloat =
    ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n;

  const tx = Math.floor(xFloat);
  const ty = Math.floor(yFloat);
  const px = (xFloat - tx) * TILE_SIZE;
  const py = (yFloat - ty) * TILE_SIZE;
  return { tx, ty, px, py };
}

async function decodeTerrariumBlob(blob: Blob): Promise<Float32Array> {
  const bitmap = await createImageBitmap(blob);
  const canvas =
    typeof OffscreenCanvas !== 'undefined'
      ? new OffscreenCanvas(TILE_SIZE, TILE_SIZE)
      : (() => {
          const c = document.createElement('canvas');
          c.width = TILE_SIZE;
          c.height = TILE_SIZE;
          return c;
        })();

  const ctx = canvas.getContext('2d') as
    | CanvasRenderingContext2D
    | OffscreenCanvasRenderingContext2D
    | null;
  if (!ctx) throw new Error('Canvas 2D za branje višine ni na voljo.');

  ctx.drawImage(bitmap, 0, 0, TILE_SIZE, TILE_SIZE);
  bitmap.close();

  const imgData = ctx.getImageData(0, 0, TILE_SIZE, TILE_SIZE).data;
  const eles = new Float32Array(TILE_SIZE * TILE_SIZE);

  for (let i = 0, p = 0; i < eles.length; i++, p += 4) {
    const r = imgData[p];
    const g = imgData[p + 1];
    const b = imgData[p + 2];
    eles[i] = r * 256 + g + b / 256 - 32768;
  }

  return eles;
}

async function getTerrariumTile(
  z: number,
  tx: number,
  ty: number,
  signal?: AbortSignal
): Promise<Float32Array | null> {
  const key = `${z}/${tx}/${ty}`;
  const mem = decodedCache.get(key);
  if (mem) return mem;

  const existing = inflightTiles.get(key);
  if (existing) return existing;

  const work = (async (): Promise<Float32Array | null> => {
    try {
      // 1) Preveri IndexedDB (100 % offline!)
      let blob = await loadTerrainTileBlob(key).catch(() => null);

      // 2) Če še ni v IndexedDB, prenesi iz AWS S3 Open Data (brez API ključa, brez 429)
      if (!blob) {
        if (!navigator.onLine) return null;
        for (const base of TERRARIUM_ENDPOINTS) {
          try {
            const res = await fetch(`${base}/${z}/${tx}/${ty}.png`, { signal });
            if (res.ok) {
              blob = await res.blob();
              // Shrani za offline uporabo v IndexedDB.
              void saveTerrainTileBlob(key, blob).catch(() => {});
              break;
            }
          } catch (err) {
            if (signal?.aborted) throw err;
          }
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

function sampleBilinear(grid: Float32Array, px: number, py: number): number {
  const x = Math.max(0, Math.min(TILE_SIZE - 1.0001, px));
  const y = Math.max(0, Math.min(TILE_SIZE - 1.0001, py));
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const x1 = Math.min(TILE_SIZE - 1, x0 + 1);
  const y1 = Math.min(TILE_SIZE - 1, y0 + 1);
  const fx = x - x0;
  const fy = y - y0;

  const e00 = grid[y0 * TILE_SIZE + x0];
  const e01 = grid[y0 * TILE_SIZE + x1];
  const e10 = grid[y1 * TILE_SIZE + x0];
  const e11 = grid[y1 * TILE_SIZE + x1];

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
 * Visokoločljivo (~14 m / piksel!) pridobivanje nadmorske višine iz AWS Terrain Terrarium
 * PNG ploščic (z13) z bilineárno interpolacijo in trajnim offline predpomnilnikom v IndexedDB.
 * Brez API ključa in brez omejitve zahtevkov (429).
 */
export async function enrichNodesWithElevation(
  nodes: GraphNode[],
  onProgress: (percent: number, done: number, total: number) => void,
  signal?: AbortSignal
): Promise<void> {
  if (nodes.length === 0) return;

  // Združi vozlišča po z13 Terrarium ploščicah (~3,5 x 3,5 km na ploščico).
  const byTile = new Map<
    string,
    { tx: number; ty: number; entries: Array<{ idx: number; px: number; py: number }> }
  >();

  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    const tc = latLonToTileCoords(n.lat, n.lon, TERRARIUM_ZOOM);
    const key = `${TERRARIUM_ZOOM}/${tc.tx}/${tc.ty}`;
    let group = byTile.get(key);
    if (!group) {
      group = { tx: tc.tx, ty: tc.ty, entries: [] };
      byTile.set(key, group);
    }
    group.entries.push({ idx: i, px: tc.px, py: tc.py });
  }

  const groups = Array.from(byTile.values());
  const totalTiles = groups.length;
  let loadedTiles = 0;
  let missingIndices: number[] = [];

  // Prenesi / preberi ploščice v majhnih vzporednih skupinah (po 4 naenkrat).
  const concurrency = 4;
  for (let i = 0; i < totalTiles; i += concurrency) {
    if (signal?.aborted) throw new Error('Prenos je bil preklican.');
    const chunk = groups.slice(i, i + concurrency);

    await Promise.all(
      chunk.map(async (g) => {
        const grid = await getTerrariumTile(TERRARIUM_ZOOM, g.tx, g.ty, signal);
        if (grid) {
          for (const entry of g.entries) {
            nodes[entry.idx].ele = sampleBilinear(grid, entry.px, entry.py);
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

  // Če je AWS S3 popolnoma nedosegljiv za katero ploščico, poskusi Open-Meteo rezervo.
  if (missingIndices.length > 0 && missingIndices.length <= 400 && navigator.onLine) {
    try {
      const missingNodes = missingIndices.map((idx) => nodes[idx]);
      await fallbackOpenMeteo(missingNodes, () => {}, signal);
    } catch {
      // Če ne uspe niti rezerva, obdrži 0 ali obstoječo vrednost brez rušenja.
    }
  }
}
