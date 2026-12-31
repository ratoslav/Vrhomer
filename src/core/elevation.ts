import type { GraphNode } from '../types';

const OPEN_METEO_ELEVATION_URL = 'https://api.open-meteo.com/v1/elevation';
const OPEN_ELEVATION_URL = 'https://api.open-elevation.com/api/v1/lookup';
const OPEN_METEO_BATCH = 100; // dokumentiran maksimum Open-Meteo
const OPEN_ELEVATION_BATCH = 150;
const BATCH_DELAY_MS = 380;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface OpenMeteoResponse {
  elevation?: number[];
}

interface OpenElevationResponse {
  results?: Array<{ elevation?: number }>;
}

async function fetchOpenMeteoBatch(
  lats: number[],
  lons: number[],
  signal?: AbortSignal
): Promise<number[]> {
  const latStr = lats.map((v) => v.toFixed(5)).join(',');
  const lonStr = lons.map((v) => v.toFixed(5)).join(',');
  const url = `${OPEN_METEO_ELEVATION_URL}?latitude=${latStr}&longitude=${lonStr}`;

  let attempt = 0;
  while (attempt < 3) {
    attempt++;
    try {
      const response = await fetch(url, { signal });
      if (response.status === 429) {
        await sleep(1800 * attempt);
        continue;
      }
      if (!response.ok) {
        throw new Error(`Open-Meteo HTTP ${response.status}`);
      }
      const data = (await response.json()) as OpenMeteoResponse;
      if (!Array.isArray(data.elevation) || data.elevation.length !== lats.length) {
        throw new Error('Neveljaven odziv Open-Meteo Elevation API.');
      }
      return data.elevation.map((e) => (Number.isFinite(e) ? e : Number.NaN));
    } catch (err) {
      if (signal?.aborted) throw err;
      if (attempt >= 3) throw err;
      await sleep(900 * attempt);
    }
  }
  throw new Error('Open-Meteo omejitev zahtevkov.');
}

async function fetchOpenElevationBatch(
  lats: number[],
  lons: number[],
  signal?: AbortSignal
): Promise<number[]> {
  const body = JSON.stringify({
    locations: lats.map((lat, i) => ({
      latitude: Number(lat.toFixed(5)),
      longitude: Number(lons[i].toFixed(5)),
    })),
  });

  let attempt = 0;
  while (attempt < 3) {
    attempt++;
    try {
      const response = await fetch(OPEN_ELEVATION_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        signal,
      });
      if (response.status === 429) {
        await sleep(2000 * attempt);
        continue;
      }
      if (!response.ok) {
        throw new Error(`Open-Elevation HTTP ${response.status}`);
      }
      const data = (await response.json()) as OpenElevationResponse;
      if (!Array.isArray(data.results) || data.results.length !== lats.length) {
        throw new Error('Neveljaven odziv Open-Elevation API.');
      }
      return data.results.map((r) =>
        typeof r.elevation === 'number' && Number.isFinite(r.elevation)
          ? r.elevation
          : Number.NaN
      );
    } catch (err) {
      if (signal?.aborted) throw err;
      if (attempt >= 3) throw err;
      await sleep(1000 * attempt);
    }
  }
  throw new Error('Open-Elevation ni na voljo.');
}

/**
 * V paketih (batch) dopolni nadmorske višine za vozlišča grafa:
 * 1) Prostorska deduplikacija (pri večjih grafih združi točke v ~100 m celice — 5x–10x manj zahtevkov).
 * 2) Primarno Open-Meteo Elevation API (paketi po 100), rezervno Open-Elevation POST API.
 * 3) Če posamezen paket spodleti na obeh API-jih, dopolni iz najbližjih uspešno prenesenih točk.
 */
export async function enrichNodesWithElevation(
  nodes: GraphNode[],
  onProgress: (percent: number, done: number, total: number) => void,
  signal?: AbortSignal
): Promise<void> {
  const totalNodes = nodes.length;
  if (totalNodes === 0) return;

  // Pri velikih grafih (Okolica 5–20 km) uporabi ~100 m celice za bistveno manj zahtevkov.
  const cellDeg = totalNodes > 3000 ? 0.0018 : totalNodes > 350 ? 0.001 : 0.00001;

  interface UniqueCell {
    key: string;
    lat: number;
    lon: number;
    ele: number;
    nodeIndices: number[];
  }

  const cellMap = new Map<string, UniqueCell>();
  for (let i = 0; i < totalNodes; i++) {
    const n = nodes[i];
    const rLat = Math.round(n.lat / cellDeg);
    const rLon = Math.round(n.lon / cellDeg);
    const key = `${rLat}:${rLon}`;
    let cell = cellMap.get(key);
    if (!cell) {
      cell = {
        key,
        lat: rLat * cellDeg,
        lon: rLon * cellDeg,
        ele: Number.NaN,
        nodeIndices: [],
      };
      cellMap.set(key, cell);
    }
    cell.nodeIndices.push(i);
  }

  const cells = Array.from(cellMap.values());
  const totalCells = cells.length;
  let useOpenElevationOnly = false;
  let succeededCount = 0;

  let i = 0;
  while (i < totalCells) {
    if (signal?.aborted) throw new Error('Prenos je bil preklican.');

    const batchSize = useOpenElevationOnly ? OPEN_ELEVATION_BATCH : OPEN_METEO_BATCH;
    const slice = cells.slice(i, i + batchSize);
    const lats = slice.map((c) => c.lat);
    const lons = slice.map((c) => c.lon);

    let elevations: number[] | null = null;

    if (!useOpenElevationOnly) {
      try {
        elevations = await fetchOpenMeteoBatch(lats, lons, signal);
      } catch (err) {
        if (signal?.aborted) throw err;
        // Preklopi na Open-Elevation kot zanesljivo rezervo za preostanek prenosa.
        useOpenElevationOnly = true;
      }
    }

    if (!elevations) {
      try {
        elevations = await fetchOpenElevationBatch(lats, lons, signal);
      } catch (err) {
        if (signal?.aborted) throw err;
        elevations = null;
      }
    }

    if (elevations) {
      for (let j = 0; j < slice.length; j++) {
        const val = elevations[j];
        if (Number.isFinite(val)) {
          slice[j].ele = val;
          succeededCount++;
        }
      }
    }

    i += slice.length;
    const done = Math.min(totalCells, i);
    const percent = Math.round((done / totalCells) * 100);
    onProgress(percent, done, totalCells);

    if (done < totalCells) {
      await sleep(BATCH_DELAY_MS);
    }
  }

  if (succeededCount === 0) {
    throw new Error('Pridobivanje višin ni uspelo (noben višinski strežnik se ne odziva). Poskusi znova čez minuto.');
  }

  // Če katera celica manjka (npr. kratka omrežna napaka), uporabi višino najbližje znane celice.
  const validCells = cells.filter((c) => Number.isFinite(c.ele));
  for (const cell of cells) {
    if (!Number.isFinite(cell.ele)) {
      let best = validCells[0];
      let bestD2 = Number.POSITIVE_INFINITY;
      for (const vc of validCells) {
        const dLat = vc.lat - cell.lat;
        const dLon = vc.lon - cell.lon;
        const d2 = dLat * dLat + dLon * dLon;
        if (d2 < bestD2) {
          bestD2 = d2;
          best = vc;
        }
      }
      cell.ele = best.ele;
    }

    for (const idx of cell.nodeIndices) {
      nodes[idx].ele = cell.ele;
    }
  }
}
