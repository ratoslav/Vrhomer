import type { GeoPoint, RoadTileData } from '../types';
import { simplifyWaysAndBuildGraph, type RawWayInput } from './graph';

export interface TunnelBridgeSegment {
  a: GeoPoint;
  b: GeoPoint;
}

/**
 * Hitro (~200 ms) prenese SAMO predore (tunnel), mostove (bridge) in pokrite prehode (covered)
 * v pravokotniku poti, da lahko pri načrtovanih poteh (Cilj / Pot) popolnoma odstranimo
 * lažne "hribe" nad predori in "luknje" pod mostovi.
 */
export async function fetchTunnelsAndBridgesInBbox(
  bounds: { south: number; west: number; north: number; east: number },
  signal?: AbortSignal
): Promise<TunnelBridgeSegment[]> {
  const pad = 0.002;
  const bbox = `${(bounds.south - pad).toFixed(5)},${(bounds.west - pad).toFixed(5)},${(bounds.north + pad).toFixed(5)},${(bounds.east + pad).toFixed(5)}`;

  const query = `
[out:json][timeout:15];
(
  way["highway"]["tunnel"]["tunnel"!="no"](${bbox});
  way["highway"]["bridge"]["bridge"!="no"](${bbox});
  way["highway"]["covered"]["covered"!="no"](${bbox});
);
out body;
>;
out skel qt;
`.trim();

  for (const endpoint of OVERPASS_ENDPOINTS) {
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
        },
        body: `data=${encodeURIComponent(query)}`,
        signal,
      });
      if (!res.ok) continue;
      const json = (await res.json()) as OverpassResponse;
      if (!Array.isArray(json.elements)) continue;

      const nodeMap = new Map<number, GeoPoint>();
      for (const el of json.elements) {
        if (el.type === 'node' && el.lat !== undefined && el.lon !== undefined) {
          nodeMap.set(el.id, { lat: el.lat, lon: el.lon });
        }
      }

      const segs: TunnelBridgeSegment[] = [];
      for (const el of json.elements) {
        if (el.type !== 'way' || !Array.isArray(el.nodes) || el.nodes.length < 2) {
          continue;
        }
        for (let i = 0; i < el.nodes.length - 1; i++) {
          const a = nodeMap.get(el.nodes[i]);
          const b = nodeMap.get(el.nodes[i + 1]);
          if (a && b) segs.push({ a, b });
        }
      }
      return segs;
    } catch (err) {
      if (signal?.aborted) throw err;
    }
  }
  return [];
}

const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
];

// Približno 5 x 5 km ploščica pri 46° severne zemljepisne širine.
export const TILE_LAT_DEG = 0.045;
export const TILE_LON_DEG = 0.065;

export function latLonToRoadTile(lat: number, lon: number): {
  tx: number;
  ty: number;
  key: string;
} {
  const ty = Math.floor(lat / TILE_LAT_DEG);
  const tx = Math.floor(lon / TILE_LON_DEG);
  return { tx, ty, key: `${tx}:${ty}` };
}

export function roadTileBounds(tx: number, ty: number): {
  south: number;
  west: number;
  north: number;
  east: number;
  centerLat: number;
  centerLon: number;
} {
  const south = ty * TILE_LAT_DEG;
  const north = (ty + 1) * TILE_LAT_DEG;
  const west = tx * TILE_LON_DEG;
  const east = (tx + 1) * TILE_LON_DEG;
  return {
    south,
    west,
    north,
    east,
    centerLat: (south + north) * 0.5,
    centerLon: (west + east) * 0.5,
  };
}

interface OverpassElement {
  type: 'node' | 'way';
  id: number;
  lat?: number;
  lon?: number;
  nodes?: number[];
  tags?: Record<string, string>;
}

interface OverpassResponse {
  elements?: OverpassElement[];
}

/**
 * Prenese eno 5 x 5 km ploščico z VSEMI cestami, stranskimi cestami,
 * makadami (track), kolesarskimi stezami (cycleway) in gozdnimi potmi (path).
 */
export interface FetchedRoadTileResult {
  tile: RoadTileData;
  /** Zaporedja vozlišč (od vhoda do izhoda) za predore in mostove, kjer se višina linearno interpolira. */
  tunnelBridgeChains: string[][];
}

export async function fetchRoadTileFromOverpass(
  tx: number,
  ty: number,
  signal?: AbortSignal
): Promise<FetchedRoadTileResult> {
  const b = roadTileBounds(tx, ty);
  // Rahel 120 m preklop na robu, da se ceste med sosednjimi ploščicami popolnoma povežejo.
  const padLat = 0.0012;
  const padLon = 0.0016;
  const bbox = `${(b.south - padLat).toFixed(5)},${(b.west - padLon).toFixed(5)},${(b.north + padLat).toFixed(5)},${(b.east + padLon).toFixed(5)}`;

  const query = `
[out:json][timeout:35];
(
  way["highway"~"^(primary|secondary|tertiary|unclassified|residential|service|track|cycleway|path|footway|steps)$"](${bbox});
);
out body;
>;
out skel qt;
`.trim();

  let json: OverpassResponse | null = null;
  let lastError: unknown = null;

  for (const endpoint of OVERPASS_ENDPOINTS) {
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
        },
        body: `data=${encodeURIComponent(query)}`,
        signal,
      });

      if (!response.ok) {
        throw new Error(`Overpass API napaka (${response.status})`);
      }

      json = (await response.json()) as OverpassResponse;
      break;
    } catch (err) {
      lastError = err;
      if (signal?.aborted) throw err;
    }
  }

  if (!json || !Array.isArray(json.elements)) {
    throw lastError instanceof Error
      ? lastError
      : new Error('Prenos cestne ploščice iz Overpass API ni uspel.');
  }

  const rawNodes = new Map<string, { lat: number; lon: number }>();
  const ways: RawWayInput[] = [];

  for (const el of json.elements) {
    if (el.type === 'node' && el.lat !== undefined && el.lon !== undefined) {
      rawNodes.set(String(el.id), { lat: el.lat, lon: el.lon });
    } else if (el.type === 'way' && Array.isArray(el.nodes) && el.nodes.length >= 2) {
      const tags = el.tags ?? {};
      const highway = tags.highway ?? 'unclassified';

      // Izloči zasebne dovoze in parkirne pasove na parkiriščih, obdrži pa vse pešpoti in servisne ceste (npr. Streliška pot).
      if (tags.access === 'private' && highway === 'service') continue;
      if (tags.service === 'parking_aisle' || tags.service === 'driveway') continue;

      let oneway: 'yes' | '-1' | 'no' = 'no';
      if (tags.oneway === 'yes' || tags.oneway === '1' || tags.oneway === 'true') {
        oneway = 'yes';
      } else if (tags.oneway === '-1') {
        oneway = '-1';
      }
      if (tags['oneway:bicycle'] === 'no') oneway = 'no';

      const isTunnelOrBridge =
        (tags.tunnel !== undefined && tags.tunnel !== 'no') ||
        (tags.bridge !== undefined && tags.bridge !== 'no') ||
        (tags.covered !== undefined && tags.covered !== 'no');

      ways.push({
        id: String(el.id),
        nodeIds: el.nodes.map(String),
        highway,
        name: tags.name || tags.ref || undefined,
        oneway,
        isTunnelOrBridge,
      });
    }
  }

  const serialized = simplifyWaysAndBuildGraph(
    {
      id: `tile-${tx}:${ty}`,
      name: `Ploščica ${tx}:${ty}`,
      centerLat: b.centerLat,
      centerLon: b.centerLon,
      radiusKm: 5,
    },
    rawNodes,
    ways,
    { maxSpacingMeters: 55, angleThresholdDeg: 14 }
  );

  const keptIds = new Set(serialized.nodes.map((n) => n.id));
  const tunnelBridgeChains: string[][] = [];
  for (const w of ways) {
    if (!w.isTunnelOrBridge) continue;
    const chain = w.nodeIds.filter((id) => keptIds.has(id));
    if (chain.length >= 3) tunnelBridgeChains.push(chain);
  }

  return {
    tile: {
      key: `${tx}:${ty}`,
      tx,
      ty,
      createdAt: Date.now(),
      nodes: serialized.nodes,
      edges: serialized.edges,
    },
    tunnelBridgeChains,
  };
}
