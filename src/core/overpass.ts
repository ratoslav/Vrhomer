import type { SerializedGraph } from '../types';
import { simplifyWaysAndBuildGraph, type RawWayInput } from './graph';

const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
];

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

export type DownloadRadiusKm = 50 | 100 | 200;

export async function fetchSurroundingRoadGraph(params: {
  centerLat: number;
  centerLon: number;
  radiusKm: DownloadRadiusKm;
  signal?: AbortSignal;
}): Promise<SerializedGraph> {
  const radiusMeters = params.radiusKm * 1000;

  // Pri večjih radijih (50 / 100 / 200 km) prilagodimo razred cest, da prenos ostane hiter in stabilen na telefonu.
  const highwayRegex =
    params.radiusKm >= 200
      ? '^(primary)$'
      : params.radiusKm >= 100
        ? '^(primary|secondary)$'
        : '^(primary|secondary|tertiary)$';

  const timeoutSec = params.radiusKm >= 200 ? 90 : params.radiusKm >= 100 ? 65 : 50;

  const query = `
[out:json][timeout:${timeoutSec}];
(
  way["highway"~"${highwayRegex}"](around:${radiusMeters},${params.centerLat.toFixed(6)},${params.centerLon.toFixed(6)});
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
        signal: params.signal,
      });

      if (!response.ok) {
        throw new Error(`Overpass API napaka (${response.status})`);
      }

      json = (await response.json()) as OverpassResponse;
      break;
    } catch (err) {
      lastError = err;
      if (params.signal?.aborted) throw err;
    }
  }

  if (!json || !Array.isArray(json.elements)) {
    throw lastError instanceof Error
      ? lastError
      : new Error('Prenos cest iz Overpass API ni uspel.');
  }

  const rawNodes = new Map<string, { lat: number; lon: number }>();
  const ways: RawWayInput[] = [];

  for (const el of json.elements) {
    if (el.type === 'node' && el.lat !== undefined && el.lon !== undefined) {
      rawNodes.set(String(el.id), { lat: el.lat, lon: el.lon });
    } else if (el.type === 'way' && Array.isArray(el.nodes) && el.nodes.length >= 2) {
      const tags = el.tags ?? {};
      const highway = tags.highway ?? 'unclassified';
      let oneway: 'yes' | '-1' | 'no' = 'no';
      if (tags.oneway === 'yes' || tags.oneway === '1' || tags.oneway === 'true') {
        oneway = 'yes';
      } else if (tags.oneway === '-1') {
        oneway = '-1';
      }
      // Kolesarji včasih lahko vozijo v obratno smer enosmerne ceste.
      if (tags['oneway:bicycle'] === 'no') oneway = 'no';

      ways.push({
        id: String(el.id),
        nodeIds: el.nodes.map(String),
        highway,
        name: tags.name || tags.ref || undefined,
        oneway,
      });
    }
  }

  if (ways.length === 0 || rawNodes.size < 2) {
    throw new Error('Na izbranem območju ni bilo najdenih primernih cest.');
  }

  const graphName = `Okolica ${params.radiusKm} km (${params.centerLat.toFixed(3)}, ${params.centerLon.toFixed(3)})`;

  // Za večji radij prilagodimo poenostavitev odsekov, da graf teče gladko tudi na telefonu.
  const maxSpacingMeters =
    params.radiusKm >= 200 ? 280 : params.radiusKm >= 100 ? 200 : 140;
  const angleThresholdDeg =
    params.radiusKm >= 200 ? 25 : params.radiusKm >= 100 ? 22 : 18;

  return simplifyWaysAndBuildGraph(
    {
      id: `local-${params.radiusKm}km-${Date.now()}`,
      name: graphName,
      centerLat: params.centerLat,
      centerLon: params.centerLon,
      radiusKm: params.radiusKm,
    },
    rawNodes,
    ways,
    { maxSpacingMeters, angleThresholdDeg }
  );
}
