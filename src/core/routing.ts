import type {
  GeoPoint,
  GpxRoute,
  NavTurnType,
  PlaceResult,
  RoadGraph,
  RouteProfile,
  RouteTurnStep,
  TrackPoint,
} from '../types';
import {
  bearingDeg,
  haversineMeters,
  lerp,
  smoothElevationsByDistance,
} from './geo';
import { enrichNodesWithElevation } from './elevation';
import { detectClimbs } from './gpxParser';

const PHOTON_URL = 'https://photon.komoot.io/api/';
const NOMINATIM_URL = 'https://nominatim.openstreetmap.org/search';
const BROUTER_URL = 'https://brouter.de/brouter';
const OSRM_BIKE_ENDPOINTS = [
  'https://routing.openstreetmap.de/routed-bike/route/v1/driving',
  'https://router.project-osrm.org/route/v1/driving',
];

function deduplicatePlaces(places: PlaceResult[]): PlaceResult[] {
  const seen = new Set<string>();
  const out: PlaceResult[] = [];
  for (const p of places) {
    const key = `${p.name.toLowerCase()}|${p.subtitle.toLowerCase()}|${p.lat.toFixed(2)}|${p.lon.toFixed(2)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(p);
  }
  // Rahla prednost rezultatom v Sloveniji.
  out.sort((a, b) => {
    const aSi = /sloven/i.test(a.subtitle) ? 0 : 1;
    const bSi = /sloven/i.test(b.subtitle) ? 0 : 1;
    return aSi - bSi;
  });
  return out.slice(0, 6);
}

/**
 * Poskusi razčleniti neposredno vnesene koordinate (npr. "46.0569, 14.5058").
 */
export function parseDirectCoords(query: string): PlaceResult | null {
  const m = query
    .trim()
    .match(/^(-?\d{1,2}(?:\.\d+)?)\s*[,;\s]\s*(-?\d{1,3}(?:\.\d+)?)$/);
  if (!m) return null;
  const lat = Number.parseFloat(m[1]);
  const lon = Number.parseFloat(m[2]);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  return {
    name: `${lat.toFixed(4)}, ${lon.toFixed(4)}`,
    subtitle: 'Koordinate',
    lat,
    lon,
  };
}

interface PhotonFeature {
  geometry?: { coordinates?: [number, number] };
  properties?: {
    name?: string;
    street?: string;
    housenumber?: string;
    city?: string;
    county?: string;
    state?: string;
    country?: string;
  };
}

interface NominatimItem {
  lat: string;
  lon: string;
  display_name: string;
  name?: string;
}

/**
 * Iskanje krajev, ulic, prelazov in vrhov prek brezplačnega Photon / Nominatim API-ja.
 */
export async function searchPlaces(
  query: string,
  bias?: GeoPoint,
  signal?: AbortSignal
): Promise<PlaceResult[]> {
  const trimmed = query.trim();
  if (trimmed.length < 2) return [];

  const direct = parseDirectCoords(trimmed);
  if (direct) return [direct];

  // 1) Poskusi Photon (hiter, brez omejitev, dobra pokritost Slovenije)
  try {
    const biasLat = bias?.lat ?? 46.0569;
    const biasLon = bias?.lon ?? 14.5058;
    const url = `${PHOTON_URL}?q=${encodeURIComponent(trimmed)}&limit=12&lat=${biasLat.toFixed(4)}&lon=${biasLon.toFixed(4)}`;
    const res = await fetch(url, { signal });
    if (res.ok) {
      const json = (await res.json()) as { features?: PhotonFeature[] };
      const features = json.features ?? [];
      if (features.length > 0) {
        const mapped = features
          .map((f): PlaceResult | null => {
            const coords = f.geometry?.coordinates;
            if (!coords || coords.length < 2) return null;
            const p = f.properties ?? {};
            const streetPart = [p.street, p.housenumber].filter(Boolean).join(' ');
            const name = p.name || streetPart || p.city || trimmed;
            const subParts = [
              p.name && streetPart && streetPart !== p.name ? streetPart : '',
              p.city && p.city !== name ? p.city : '',
              p.county && p.county !== name && p.county !== p.city ? p.county : '',
              p.country && p.country !== name ? p.country : '',
            ].filter(Boolean);
            return {
              name,
              subtitle: subParts.join(', ') || `${coords[1].toFixed(4)}, ${coords[0].toFixed(4)}`,
              lat: coords[1],
              lon: coords[0],
            };
          })
          .filter((v): v is PlaceResult => v !== null);
        return deduplicatePlaces(mapped);
      }
    }
  } catch (err) {
    if (signal?.aborted) throw err;
  }

  // 2) Rezervni vir: Nominatim (OpenStreetMap)
  const nomUrl = `${NOMINATIM_URL}?format=json&limit=6&q=${encodeURIComponent(trimmed)}`;
  const nomRes = await fetch(nomUrl, { signal });
  if (!nomRes.ok) {
    throw new Error('Iskanje lokacije trenutno ni uspelo.');
  }
  const items = (await nomRes.json()) as NominatimItem[];
  const mappedNom = items
    .map((item): PlaceResult | null => {
      const lat = Number.parseFloat(item.lat);
      const lon = Number.parseFloat(item.lon);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
      const parts = item.display_name.split(',').map((s) => s.trim());
      const name = item.name?.trim() || parts[0] || trimmed;
      const subtitle = parts.slice(1, 4).join(', ');
      return { name, subtitle, lat, lon };
    })
    .filter((v): v is PlaceResult => v !== null);
  return deduplicatePlaces(mappedNom);
}

interface OsrmStep {
  distance: number;
  name?: string;
  maneuver?: {
    type?: string;
    modifier?: string;
    location?: [number, number]; // [lon, lat]
  };
}

interface OsrmRouteResponse {
  code?: string;
  routes?: Array<{
    distance: number;
    duration: number;
    geometry?: {
      type: 'LineString';
      coordinates: Array<[number, number]>; // [lon, lat]
    };
    legs?: Array<{
      steps?: OsrmStep[];
    }>;
  }>;
}

function mapOsrmManeuver(
  maneuverType?: string,
  modifier?: string
): { type: NavTurnType; title: string } | null {
  if (maneuverType === 'depart') {
    return { type: 'straight', title: 'Začetek poti' };
  }
  if (maneuverType === 'arrive') {
    return { type: 'summit', title: 'Cilj' };
  }
  if (maneuverType === 'roundabout' || maneuverType === 'rotary') {
    if (modifier?.includes('left')) return { type: 'left', title: 'Krožišče · levo' };
    if (modifier?.includes('right')) return { type: 'right', title: 'Krožišče · desno' };
    return { type: 'straight', title: 'Krožišče · naravnost' };
  }

  switch (modifier) {
    case 'sharp left':
      return { type: 'sharp-left', title: 'Ostro levo' };
    case 'left':
      return { type: 'left', title: 'Zavij levo' };
    case 'slight left':
      return { type: 'slight-left', title: 'Rahlo levo' };
    case 'sharp right':
      return { type: 'sharp-right', title: 'Ostro desno' };
    case 'right':
      return { type: 'right', title: 'Zavij desno' };
    case 'slight right':
      return { type: 'slight-right', title: 'Rahlo desno' };
    case 'uturn':
      return { type: 'sharp-left', title: 'Obrni se' };
    case 'straight':
    default:
      if (maneuverType === 'continue' || maneuverType === 'new name') {
        return { type: 'straight', title: 'Nadaljuj naravnost' };
      }
      return { type: 'straight', title: 'Naravnost' };
  }
}

/**
 * Zgosti/prerazporedi točke tako, da je razmik med sosednjimi točkami ~45–60 m
 * (dovolj natančno za 50 m okno naklona, hkrati pa hitri Open-Meteo paketi).
 */
function resamplePolyline(coords: GeoPoint[], stepMeters = 55): Array<GeoPoint & { dist: number }> {
  if (coords.length < 2) return [];
  const cum: number[] = [0];
  for (let i = 1; i < coords.length; i++) {
    cum.push(cum[i - 1] + haversineMeters(coords[i - 1], coords[i]));
  }
  const total = cum[cum.length - 1];
  if (total < 10) return [];

  // Na zelo dolgih turah (> 25 km) rahlo povečaj korak, da ostane prenos hiter.
  const effectiveStep =
    total > 60000 ? 110 : total > 25000 ? 80 : stepMeters;

  const out: Array<GeoPoint & { dist: number }> = [];
  let idx = 0;
  for (let d = 0; d < total; d += effectiveStep) {
    while (idx + 1 < cum.length - 1 && cum[idx + 1] < d) idx++;
    const segLen = Math.max(1e-6, cum[idx + 1] - cum[idx]);
    const t = Math.max(0, Math.min(1, (d - cum[idx]) / segLen));
    out.push({
      lat: lerp(coords[idx].lat, coords[idx + 1].lat, t),
      lon: lerp(coords[idx].lon, coords[idx + 1].lon, t),
      dist: d,
    });
  }
  const last = coords[coords.length - 1];
  out.push({ lat: last.lat, lon: last.lon, dist: total });
  return out;
}

function findNearestDistOnPolyline(
  pts: Array<GeoPoint & { dist: number }>,
  target: GeoPoint,
  searchFromIndex = 0
): { dist: number; index: number } {
  let bestD = Number.POSITIVE_INFINITY;
  let bestDistMeters = pts[0]?.dist ?? 0;
  let bestIdx = searchFromIndex;

  for (let i = searchFromIndex; i < pts.length; i++) {
    const m = haversineMeters(pts[i], target);
    if (m < bestD) {
      bestD = m;
      bestDistMeters = pts[i].dist;
      bestIdx = i;
    }
    // Ne skači daleč nazaj, če smo našli zelo blizu točko.
    if (bestD < 15 && i - bestIdx > 8) break;
  }

  return { dist: bestDistMeters, index: bestIdx };
}

async function buildRouteWithElevation(
  name: string,
  rawCoords: GeoPoint[],
  turnSteps: RouteTurnStep[],
  sourceKind: 'routed' | 'offline-routed',
  smoothWindowMeters: number,
  onProgress: (message: string, percent: number) => void,
  signal?: AbortSignal,
  prebuiltElevations?: number[]
): Promise<GpxRoute> {
  const resampled = resamplePolyline(rawCoords, 55);
  if (resampled.length < 2) {
    throw new Error('Izračunana pot je prekratka.');
  }

  let rawEles: number[];
  if (prebuiltElevations && prebuiltElevations.length === rawCoords.length) {
    // Za offline graf že imamo višine iz IndexedDB.
    const cum: number[] = [0];
    for (let i = 1; i < rawCoords.length; i++) {
      cum.push(cum[i - 1] + haversineMeters(rawCoords[i - 1], rawCoords[i]));
    }
    let idx = 0;
    rawEles = resampled.map((p) => {
      while (idx + 1 < cum.length - 1 && cum[idx + 1] < p.dist) idx++;
      const span = Math.max(1e-6, cum[idx + 1] - cum[idx]);
      const t = Math.max(0, Math.min(1, (p.dist - cum[idx]) / span));
      return lerp(prebuiltElevations[idx], prebuiltElevations[idx + 1], t);
    });
  } else {
    onProgress(`Dodajam višine 0 % (${resampled.length} točk)…`, 35);
    const fakeNodes = resampled.map((p, i) => ({
      id: String(i),
      lat: p.lat,
      lon: p.lon,
      ele: 0,
    }));
    await enrichNodesWithElevation(
      fakeNodes,
      (pct, done, total) => {
        onProgress(
          `Dodajam višine ${pct} % (${done}/${total})…`,
          35 + Math.round(pct * 0.58)
        );
      },
      signal
    );
    rawEles = fakeNodes.map((n) => n.ele);
  }

  const distances = resampled.map((p) => p.dist);
  // Realno okno glajenja (60–85 m) ohrani prave strmine klancev (npr. Miren -> Cerje).
  const clampedWindow = Math.max(55, Math.min(90, smoothWindowMeters));
  const smoothedEles = smoothElevationsByDistance(distances, rawEles, clampedWindow);

  const points: TrackPoint[] = [];
  let totalGain = 0;

  for (let i = 0; i < resampled.length; i++) {
    const bearing =
      i < resampled.length - 1
        ? bearingDeg(resampled[i], resampled[i + 1])
        : i > 0
          ? points[i - 1].bearing
          : 0;
    if (i > 0) {
      const dE = smoothedEles[i] - smoothedEles[i - 1];
      if (dE > 0) totalGain += dE;
    }
    points.push({
      lat: resampled[i].lat,
      lon: resampled[i].lon,
      rawEle: rawEles[i],
      ele: smoothedEles[i],
      dist: resampled[i].dist,
      bearing,
    });
  }

  // Preslikaj navigacijske korake na točne kumulativne razdalje vzorčene poti.
  let searchIdx = 0;
  const alignedSteps: RouteTurnStep[] = turnSteps.map((step) => {
    const found = findNearestDistOnPolyline(resampled, step, searchIdx);
    searchIdx = found.index;
    return {
      ...step,
      distMeters: found.dist,
    };
  });

  onProgress('Zaznavam klance na poti…', 96);
  const climbs = detectClimbs(points);

  return {
    name,
    points,
    totalDist: distances[distances.length - 1],
    totalGain,
    smoothWindowMeters: clampedWindow,
    climbs,
    turnSteps: alignedSteps,
    sourceKind,
  };
}

/**
 * Izračuna pravo cestno-kolesarsko pot A → B:
 * 1) Primarno prek BRouter (fastbike) — hitro, brez API ključa in že z vgrajenimi gladkimi višinami!
 * 2) Rezervno prek OSM OSRM (routed-bike) + Open-Meteo Elevation API.
 * 3) Offline prek A* na lokalnem grafu iz IndexedDB.
 */
interface BRouterResponse {
  features?: Array<{
    geometry?: {
      coordinates?: Array<[number, number, number?]>; // [lon, lat, ele]
    };
  }>;
}

export async function calculateCyclingRoute(params: {
  start: PlaceResult;
  end: PlaceResult;
  profile: RouteProfile;
  smoothWindowMeters: number;
  offlineGraph?: RoadGraph | null;
  onProgress: (message: string, percent: number) => void;
  signal?: AbortSignal;
}): Promise<GpxRoute> {
  const { start, end, profile, smoothWindowMeters, onProgress, signal } = params;
  const profileLabel =
    profile === 'mtb' ? 'Gozd / MTB' : profile === 'trekking' ? 'Makadam' : 'Cesta';
  onProgress(`Iščem pot (${profileLabel})…`, 18);

  let lastError: unknown = null;
  const routeName = `${start.name} → ${end.name}`;

  if (navigator.onLine) {
    // 1) BRouter (fastbike / trekking / mtb) — prava kolesarska/gozdna pot + gladke višine!
    try {
      const bUrl = `${BROUTER_URL}?lonlats=${start.lon.toFixed(6)},${start.lat.toFixed(6)}|${end.lon.toFixed(6)},${end.lat.toFixed(6)}&profile=${profile}&alternativeidx=0&format=geojson`;
      const bRes = await fetch(bUrl, { signal });
      if (bRes.ok) {
        const bJson = (await bRes.json()) as BRouterResponse;
        const rawCoords = bJson.features?.[0]?.geometry?.coordinates;
        if (rawCoords && rawCoords.length >= 2) {
          const coords: GeoPoint[] = rawCoords.map(([lon, lat]) => ({ lat, lon }));
          const eles: number[] = rawCoords.map(([, , e]) =>
            typeof e === 'number' && Number.isFinite(e) ? e : 0
          );
          const hasElevations = eles.some((v) => v > 0);
          onProgress('Glajenje višinskega profila…', 72);
          return buildRouteWithElevation(
            routeName,
            coords,
            [],
            'routed',
            smoothWindowMeters,
            onProgress,
            signal,
            hasElevations ? eles : undefined
          );
        }
      }
    } catch (err) {
      lastError = err;
      if (signal?.aborted) throw err;
    }

    // 2) Rezervni vir: OSRM bicycle + Open-Meteo batch višine
    onProgress('Poskušam rezervni usmerjevalnik (OSRM)…', 24);
    const coordPair = `${start.lon.toFixed(6)},${start.lat.toFixed(6)};${end.lon.toFixed(6)},${end.lat.toFixed(6)}`;
    let routeJson: OsrmRouteResponse | null = null;

    for (const base of OSRM_BIKE_ENDPOINTS) {
      try {
        const url = `${base}/${coordPair}?overview=full&geometries=geojson&steps=true`;
        const res = await fetch(url, { signal });
        if (!res.ok) throw new Error(`Usmerjevalnik napaka (${res.status})`);
        const data = (await res.json()) as OsrmRouteResponse;
        if (data.code === 'Ok' && data.routes && data.routes.length > 0) {
          routeJson = data;
          break;
        }
        throw new Error('Poti ni bilo mogoče najti.');
      } catch (err) {
        lastError = err;
        if (signal?.aborted) throw err;
      }
    }

    if (routeJson && routeJson.routes?.[0]?.geometry?.coordinates?.length) {
      const r = routeJson.routes[0];
      const coords: GeoPoint[] = r.geometry!.coordinates.map(([lon, lat]) => ({
        lat,
        lon,
      }));

      const turnSteps: RouteTurnStep[] = [];
      const steps = r.legs?.[0]?.steps ?? [];
      for (const st of steps) {
        const m = st.maneuver;
        if (!m?.location || m.type === 'depart') continue;
        const mapped = mapOsrmManeuver(m.type, m.modifier);
        if (!mapped) continue;
        turnSteps.push({
          distMeters: 0,
          lon: m.location[0],
          lat: m.location[1],
          type: mapped.type,
          title: mapped.title,
          roadName: st.name?.trim() || undefined,
        });
      }

      return buildRouteWithElevation(
        routeName,
        coords,
        turnSteps,
        'routed',
        smoothWindowMeters,
        onProgress,
        signal
      );
    }
  }

  // Offline rezervna pot: A* po prenesenem cestnem grafu (IndexedDB).
  if (params.offlineGraph) {
    onProgress('Brez povezave — iščem pot po offline grafu…', 25);
    const offline = findOfflineGraphPath(params.offlineGraph, start, end);
    if (offline) {
      return buildRouteWithElevation(
        `${start.name} → ${end.name} (offline)`,
        offline.coords,
        [],
        'offline-routed',
        smoothWindowMeters,
        onProgress,
        signal,
        offline.elevations
      );
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error('Izračun poti ni uspel. Preverite povezavo ali prenesite lokalni graf.');
}

function findNearestNodeId(graph: RoadGraph, point: GeoPoint): string | null {
  let bestId: string | null = null;
  let bestDist = Number.POSITIVE_INFINITY;
  for (const n of graph.nodes.values()) {
    const d = haversineMeters(n, point);
    if (d < bestDist) {
      bestDist = d;
      bestId = n.id;
    }
  }
  return bestDist <= 2500 ? bestId : null;
}

/**
 * Enostaven A* za iskanje najkrajše poti po prenesenem offline grafu (IndexedDB).
 */
function findOfflineGraphPath(
  graph: RoadGraph,
  start: GeoPoint,
  end: GeoPoint
): { coords: GeoPoint[]; elevations: number[] } | null {
  const startId = findNearestNodeId(graph, start);
  const goalId = findNearestNodeId(graph, end);
  if (!startId || !goalId || startId === goalId) return null;

  const goalNode = graph.nodes.get(goalId)!;

  const gScore = new Map<string, number>([[startId, 0]]);
  const cameFrom = new Map<string, string>();
  const open = new Set<string>([startId]);
  const fScore = new Map<string, number>([
    [startId, haversineMeters(graph.nodes.get(startId)!, goalNode)],
  ]);

  let guard = 0;
  while (open.size > 0 && guard++ < 15000) {
    let curr = '';
    let bestF = Number.POSITIVE_INFINITY;
    for (const id of open) {
      const f = fScore.get(id) ?? Number.POSITIVE_INFINITY;
      if (f < bestF) {
        bestF = f;
        curr = id;
      }
    }
    if (!curr) break;
    if (curr === goalId) {
      const coords: GeoPoint[] = [];
      const elevations: number[] = [];
      let trace: string | undefined = goalId;
      while (trace) {
        const n = graph.nodes.get(trace);
        if (n) {
          coords.push({ lat: n.lat, lon: n.lon });
          elevations.push(n.ele);
        }
        trace = cameFrom.get(trace);
      }
      coords.reverse();
      elevations.reverse();
      return { coords, elevations };
    }

    open.delete(curr);
    const currG = gScore.get(curr) ?? Number.POSITIVE_INFINITY;
    for (const edge of graph.outEdges.get(curr) ?? []) {
      const tentativeG = currG + edge.length;
      if (tentativeG < (gScore.get(edge.to) ?? Number.POSITIVE_INFINITY)) {
        cameFrom.set(edge.to, curr);
        gScore.set(edge.to, tentativeG);
        const nextNode = graph.nodes.get(edge.to);
        if (nextNode) {
          fScore.set(edge.to, tentativeG + haversineMeters(nextNode, goalNode));
          open.add(edge.to);
        }
      }
    }
  }

  return null;
}
