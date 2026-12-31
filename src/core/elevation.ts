import type { GraphNode } from '../types';

const OPEN_ELEVATION_URL = 'https://api.open-elevation.com/api/v1/lookup';
const OPEN_METEO_ELEVATION_URL = 'https://api.open-meteo.com/v1/elevation';
const OE_BATCH_SIZE = 350;
const OM_BATCH_SIZE = 100;
const BATCH_DELAY_MS = 220;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface OpenElevationResponse {
  results?: Array<{ elevation?: number }>;
}

interface OpenMeteoResponse {
  elevation?: number[];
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
        await sleep(1400 * attempt);
        continue;
      }
      if (!response.ok) {
        throw new Error(`Open-Elevation HTTP ${response.status}`);
      }
      const data = (await response.json()) as OpenElevationResponse;
      if (!Array.isArray(data.results) || data.results.length !== lats.length) {
        throw new Error('Neveljaven odziv Open-Elevation.');
      }
      return data.results.map((r) =>
        typeof r.elevation === 'number' && Number.isFinite(r.elevation)
          ? r.elevation
          : Number.NaN
      );
    } catch (err) {
      if (signal?.aborted) throw err;
      if (attempt >= 3) throw err;
      await sleep(700 * attempt);
    }
  }
  throw new Error('Open-Elevation ni na voljo.');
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
        throw new Error('Neveljaven odziv Open-Meteo.');
      }
      return data.elevation.map((e) => (Number.isFinite(e) ? e : Number.NaN));
    } catch (err) {
      if (signal?.aborted) throw err;
      if (attempt >= 3) throw err;
      await sleep(800 * attempt);
    }
  }
  throw new Error('Open-Meteo ni na voljo.');
}

async function fetchElevationArray(
  lats: number[],
  lons: number[],
  onProgress: (percent: number, done: number, total: number) => void,
  signal?: AbortSignal
): Promise<number[]> {
  const total = lats.length;
  const out = new Array<number>(total).fill(Number.NaN);
  let preferMeteo = false;
  let validCount = 0;
  let i = 0;

  while (i < total) {
    if (signal?.aborted) throw new Error('Prenos je bil preklican.');

    const size = preferMeteo ? OM_BATCH_SIZE : OE_BATCH_SIZE;
    const end = Math.min(total, i + size);
    const sliceLat = lats.slice(i, end);
    const sliceLon = lons.slice(i, end);

    let vals: number[] | null = null;

    if (!preferMeteo) {
      try {
        vals = await fetchOpenElevationBatch(sliceLat, sliceLon, signal);
      } catch (err) {
        if (signal?.aborted) throw err;
        preferMeteo = true;
      }
    }

    if (!vals) {
      // Če smo preklopili na Open-Meteo, razbij večji kos na pakete po 100.
      const subVals: number[] = [];
      for (let s = 0; s < sliceLat.length; s += OM_BATCH_SIZE) {
        if (signal?.aborted) throw new Error('Prenos je bil preklican.');
        const sEnd = Math.min(sliceLat.length, s + OM_BATCH_SIZE);
        try {
          const part = await fetchOpenMeteoBatch(
            sliceLat.slice(s, sEnd),
            sliceLon.slice(s, sEnd),
            signal
          );
          subVals.push(...part);
        } catch (err) {
          if (signal?.aborted) throw err;
          for (let k = s; k < sEnd; k++) subVals.push(Number.NaN);
        }
        if (sEnd < sliceLat.length) await sleep(BATCH_DELAY_MS);
      }
      vals = subVals;
    }

    for (let j = 0; j < vals.length; j++) {
      if (Number.isFinite(vals[j])) {
        out[i + j] = vals[j];
        validCount++;
      }
    }

    i = end;
    onProgress(Math.round((i / total) * 100), i, total);
    if (i < total) await sleep(BATCH_DELAY_MS);
  }

  if (validCount === 0) {
    throw new Error('Višinski strežniki trenutno ne odgovarjajo. Poskusi znova čez minuto.');
  }

  return out;
}

/**
 * Hitro in zanesljivo pridobivanje nadmorskih višin za poljubno velik cestni graf:
 * - Za večje grafe (> 300 vozlišč, npr. Okolica 5/10/20 km) zgradi redno mrežo ~22–32 × 22–32
 *   točk (samo 2–4 Open-Elevation POST zahtevke, ~2–4 sekunde!) in vsako vozlišče gladko
 *   bilineárno interpolira — brez stopnic in brez omejitve zahtevkov!
 * - Za manjše poti (≤ 300 točk) prenese točne višine vseh točk.
 */
export async function enrichNodesWithElevation(
  nodes: GraphNode[],
  onProgress: (percent: number, done: number, total: number) => void,
  signal?: AbortSignal
): Promise<void> {
  const totalNodes = nodes.length;
  if (totalNodes === 0) return;

  if (totalNodes <= 300) {
    const lats = nodes.map((n) => n.lat);
    const lons = nodes.map((n) => n.lon);
    const eles = await fetchElevationArray(lats, lons, onProgress, signal);
    fillNearestNaN(eles);
    for (let i = 0; i < totalNodes; i++) {
      nodes[i].ele = eles[i];
    }
    return;
  }

  // Izračunaj ovojnico (bounding box) grafa in sestavi redno mrežo.
  let minLat = Infinity;
  let maxLat = -Infinity;
  let minLon = Infinity;
  let maxLon = -Infinity;
  for (const n of nodes) {
    if (n.lat < minLat) minLat = n.lat;
    if (n.lat > maxLat) maxLat = n.lat;
    if (n.lon < minLon) minLon = n.lon;
    if (n.lon > maxLon) maxLon = n.lon;
  }

  const latSpan = Math.max(0.002, maxLat - minLat);
  const lonSpan = Math.max(0.002, maxLon - minLon);

  // Ciljno ~500–960 mrežnih točk (2–3 hitri POST zahtevki na Open-Elevation).
  const gridN = totalNodes > 25000 ? 31 : totalNodes > 8000 ? 27 : 23;
  const rows = gridN;
  const cols = gridN;

  const gridLats: number[] = [];
  const gridLons: number[] = [];
  for (let r = 0; r < rows; r++) {
    const lat = minLat + (r / (rows - 1)) * latSpan;
    for (let c = 0; c < cols; c++) {
      const lon = minLon + (c / (cols - 1)) * lonSpan;
      gridLats.push(lat);
      gridLons.push(lon);
    }
  }

  const gridEles = await fetchElevationArray(gridLats, gridLons, onProgress, signal);

  // Dopolni morebitne manjkajoče celice iz najbližje znane vrednosti.
  const validCoords: Array<{ r: number; c: number; ele: number }> = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const val = gridEles[r * cols + c];
      if (Number.isFinite(val)) validCoords.push({ r, c, ele: val });
    }
  }
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const idx = r * cols + c;
      if (!Number.isFinite(gridEles[idx])) {
        let bestEle = validCoords[0].ele;
        let bestD2 = Infinity;
        for (const vc of validCoords) {
          const d2 = (vc.r - r) * (vc.r - r) + (vc.c - c) * (vc.c - c);
          if (d2 < bestD2) {
            bestD2 = d2;
            bestEle = vc.ele;
          }
        }
        gridEles[idx] = bestEle;
      }
    }
  }

  // Bilinearna interpolacija za vsako vozlišče grafa (gladki prehodi brez stopnic).
  for (const n of nodes) {
    const fy = Math.max(0, Math.min(rows - 1.0001, ((n.lat - minLat) / latSpan) * (rows - 1)));
    const fx = Math.max(0, Math.min(cols - 1.0001, ((n.lon - minLon) / lonSpan) * (cols - 1)));
    const r0 = Math.floor(fy);
    const c0 = Math.floor(fx);
    const r1 = Math.min(rows - 1, r0 + 1);
    const c1 = Math.min(cols - 1, c0 + 1);
    const ty = fy - r0;
    const tx = fx - c0;

    const e00 = gridEles[r0 * cols + c0];
    const e01 = gridEles[r0 * cols + c1];
    const e10 = gridEles[r1 * cols + c0];
    const e11 = gridEles[r1 * cols + c1];

    const top = e00 + (e01 - e00) * tx;
    const bot = e10 + (e11 - e10) * tx;
    n.ele = top + (bot - top) * ty;
  }
}

function fillNearestNaN(values: number[]): void {
  let lastValid = values.find((v) => Number.isFinite(v)) ?? 0;
  for (let i = 0; i < values.length; i++) {
    if (Number.isFinite(values[i])) lastValid = values[i];
    else values[i] = lastValid;
  }
}
