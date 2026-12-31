import type { GraphNode } from '../types';

const OPEN_METEO_ELEVATION_URL = 'https://api.open-meteo.com/v1/elevation';
const BATCH_SIZE = 60; // zanesljivejši manjši paketi
const BATCH_DELAY_MS = 260;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface ElevationResponse {
  elevation?: number[];
}

async function fetchBatchWithRetry(
  lats: number[],
  lons: number[],
  signal?: AbortSignal
): Promise<number[]> {
  const latStr = lats.map((v) => v.toFixed(5)).join(',');
  const lonStr = lons.map((v) => v.toFixed(5)).join(',');
  const url = `${OPEN_METEO_ELEVATION_URL}?latitude=${latStr}&longitude=${lonStr}`;

  let attempt = 0;
  while (attempt < 4) {
    attempt++;
    try {
      const response = await fetch(url, { signal });
      if (response.status === 429) {
        await sleep(900 * attempt);
        continue;
      }
      if (!response.ok) {
        throw new Error(`Open-Meteo Elevation API napaka (${response.status})`);
      }
      const data = (await response.json()) as ElevationResponse;
      if (!Array.isArray(data.elevation) || data.elevation.length !== lats.length) {
        throw new Error('Neveljaven odziv Open-Meteo Elevation API.');
      }
      return data.elevation.map((e) => (Number.isFinite(e) ? e : 0));
    } catch (err) {
      if (signal?.aborted) throw err;
      if (attempt >= 4) throw err;
      await sleep(600 * attempt);
    }
  }
  throw new Error('Pridobivanje višin ni uspelo po več poskusih.');
}

/**
 * V paketih (batch) dopolni nadmorske višine za vozlišča grafa prek
 * Open-Meteo Elevation API brez prekoračitve omejitev zahtevkov.
 */
export async function enrichNodesWithElevation(
  nodes: GraphNode[],
  onProgress: (percent: number, done: number, total: number) => void,
  signal?: AbortSignal
): Promise<void> {
  const total = nodes.length;
  if (total === 0) return;

  for (let i = 0; i < total; i += BATCH_SIZE) {
    if (signal?.aborted) throw new Error('Prenos je bil preklican.');

    const slice = nodes.slice(i, i + BATCH_SIZE);
    const lats = slice.map((n) => n.lat);
    const lons = slice.map((n) => n.lon);

    const elevations = await fetchBatchWithRetry(lats, lons, signal);
    for (let j = 0; j < slice.length; j++) {
      slice[j].ele = elevations[j];
    }

    const done = Math.min(total, i + slice.length);
    const percent = Math.round((done / total) * 100);
    onProgress(percent, done, total);

    if (done < total) {
      await sleep(BATCH_DELAY_MS);
    }
  }
}
