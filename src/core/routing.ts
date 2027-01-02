import type {
  GeoPoint,
  GpxRoute,
  NavTurnType,
  PlaceResult,
  RoadGraph,
  RouteAlternative,
  RouteProfile,
  RouteTurnStep,
  TrackPoint,
} from '../types';
import {
  bearingDeg,
  haversineMeters,
  lerp,
  projectPointToSegment,
  smoothElevationsByDistance,
} from './geo';
import { enrichNodesWithElevation } from './elevation';
import { detectClimbs } from './gpxParser';
import {
  fetchTunnelsAndBridgesInBbox,
  type TunnelBridgeSegment,
} from './overpass';
import type { RideHistoryManager } from './rideHistory';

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

/**
 * Za vse odseke poti, ki potekajo skozi OSM predor (tunnel=yes), pokrit prehod (covered=yes)
 * ali čez most (bridge=yes), linearno interpolira višino od 30 m pred vhodom do 30 m za izhodom.
 * To popolnoma odstrani lažne "hribe" nad predori (npr. kolesarski predor pod Kostanjevico!).
 */
function interpolateAcrossTunnelsAndBridges(
  points: Array<GeoPoint & { dist: number }>,
  elevations: number[],
  segments: TunnelBridgeSegment[]
): number[] {
  const n = points.length;
  if (n < 3 || segments.length === 0) return elevations.slice();

  const onStructure = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const pt = points[i];
    for (const seg of segments) {
      // Hiter bbox predfilter (~180 m) pred točno projekcijo
      const minLat = Math.min(seg.a.lat, seg.b.lat) - 0.0004;
      const maxLat = Math.max(seg.a.lat, seg.b.lat) + 0.0004;
      if (pt.lat < minLat || pt.lat > maxLat) continue;
      const minLon = Math.min(seg.a.lon, seg.b.lon) - 0.0005;
      const maxLon = Math.max(seg.a.lon, seg.b.lon) + 0.0005;
      if (pt.lon < minLon || pt.lon > maxLon) continue;

      const proj = projectPointToSegment(pt, seg.a, seg.b);
      if (proj.distMeters <= 16) {
        onStructure[i] = 1;
        break;
      }
    }
  }

  // Razširi označbo še za 1 točko (~30–50 m) pred vhodom in za izhodom (portalni pas),
  // da pobočje tik nad betonskim portalom predora ne ustvari lažne špice!
  const masked = new Uint8Array(onStructure);
  for (let i = 0; i < n; i++) {
    if (onStructure[i]) {
      if (i > 0) masked[i - 1] = 1;
      if (i + 1 < n) masked[i + 1] = 1;
    }
  }

  const out = elevations.slice();
  let i = 0;
  while (i < n) {
    if (!masked[i]) {
      i++;
      continue;
    }
    let j = i;
    while (j < n && masked[j]) j++;

    const anchorStart = Math.max(0, i - 1);
    const anchorEnd = Math.min(n - 1, j);
    const totalSpan = Math.max(1e-6, points[anchorEnd].dist - points[anchorStart].dist);
    const eStart = out[anchorStart];
    const eEnd = out[anchorEnd];

    for (let k = anchorStart + 1; k < anchorEnd; k++) {
      const t = (points[k].dist - points[anchorStart].dist) / totalSpan;
      out[k] = lerp(eStart, eEnd, t);
    }

    i = j;
  }

  return out;
}

async function buildRouteWithElevation(
  name: string,
  rawCoords: GeoPoint[],
  turnSteps: RouteTurnStep[],
  sourceKind: 'routed' | 'offline-routed',
  smoothWindowMeters: number,
  onProgress: (message: string, percent: number) => void,
  signal?: AbortSignal,
  fallbackElevations?: number[],
  preferPrebuilt = false,
  tunnelBridgeSegments: TunnelBridgeSegment[] = []
): Promise<GpxRoute> {
  const resampled = resamplePolyline(rawCoords, 50);
  if (resampled.length < 2) {
    throw new Error('Izračunana pot je prekratka.');
  }

  let rawEles: number[] | null = null;

  const interpolateFallback = (): number[] | null => {
    if (!fallbackElevations || fallbackElevations.length !== rawCoords.length) {
      return null;
    }
    const cum: number[] = [0];
    for (let i = 1; i < rawCoords.length; i++) {
      cum.push(cum[i - 1] + haversineMeters(rawCoords[i - 1], rawCoords[i]));
    }
    let idx = 0;
    return resampled.map((p) => {
      while (idx + 1 < cum.length - 1 && cum[idx + 1] < p.dist) idx++;
      const span = Math.max(1e-6, cum[idx + 1] - cum[idx]);
      const t = Math.max(0, Math.min(1, (p.dist - cum[idx]) / span));
      return lerp(fallbackElevations[idx], fallbackElevations[idx + 1], t);
    });
  };

  if (preferPrebuilt) {
    rawEles = interpolateFallback();
  }

  // Vedno poskusi Mapterhorn ARSO LiDAR / TINITALY DMR (~3,5 m, goli teren brez streh in dreves!)
  if (!rawEles) {
    onProgress('Dodajam LiDAR višine (Mapterhorn)…', 55);
    const fakeNodes = resampled.map((p, i) => ({
      id: String(i),
      lat: p.lat,
      lon: p.lon,
      ele: Number.NaN,
    }));
    await enrichNodesWithElevation(
      fakeNodes,
      (pct) => {
        onProgress(`Dodajam LiDAR višine ${pct} %…`, 55 + Math.round(pct * 0.35));
      },
      signal
    );
    const validRatio =
      fakeNodes.filter((n) => Number.isFinite(n.ele)).length / fakeNodes.length;
    if (validRatio > 0.85) {
      const fb = interpolateFallback();
      rawEles = fakeNodes.map((n, i) =>
        Number.isFinite(n.ele) ? n.ele : fb ? fb[i] : 0
      );
    } else {
      rawEles = interpolateFallback() ?? fakeNodes.map((n) => (Number.isFinite(n.ele) ? n.ele : 0));
    }
  }

  const distances = resampled.map((p) => p.dist);
  // 1) Najprej točno izravnaj vse OSM predore (tunnel=yes), pokrite prehode in mostove!
  const tunnelCleaned = interpolateAcrossTunnelsAndBridges(
    resampled,
    rawEles,
    tunnelBridgeSegments
  );
  // 2) Varnostna mreža za morebitne neoznačene predore/nadvoze
  const cleanedEles = flattenTunnelBridgeSpikes(distances, tunnelCleaned);
  // 3) Realno okno glajenja (60–85 m) ohrani prave strmine klancev (npr. Miren -> Cerje).
  const clampedWindow = Math.max(55, Math.min(90, smoothWindowMeters));
  const smoothedEles = smoothElevationsByDistance(distances, cleanedEles, clampedWindow);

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

interface BRouterCandidate {
  coords: GeoPoint[];
  fallbackEles?: number[];
  label: string;
  viaGuided?: boolean;
}

async function fetchBRouterCandidate(
  start: PlaceResult,
  end: PlaceResult,
  profile: RouteProfile,
  alternativeIdx: number,
  label: string,
  signal?: AbortSignal,
  via?: GeoPoint
): Promise<BRouterCandidate | null> {
  const lonlats = via
    ? `${start.lon.toFixed(6)},${start.lat.toFixed(6)}|${via.lon.toFixed(6)},${via.lat.toFixed(6)}|${end.lon.toFixed(6)},${end.lat.toFixed(6)}`
    : `${start.lon.toFixed(6)},${start.lat.toFixed(6)}|${end.lon.toFixed(6)},${end.lat.toFixed(6)}`;
  const bUrl = `${BROUTER_URL}?lonlats=${lonlats}&profile=${profile}&alternativeidx=${alternativeIdx}&format=geojson`;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const bRes = await fetch(bUrl, { signal });
      if (!bRes.ok) {
        // BRouter včasih vrne začasen thread-priority-watchdog (400/500) -> en kratek ponovni poskus
        if (attempt === 0 && (bRes.status === 400 || bRes.status >= 500)) {
          await new Promise((r) => window.setTimeout(r, 450));
          continue;
        }
        return null;
      }
      const txt = await bRes.text();
      if (!txt.trim().startsWith('{')) {
        if (attempt === 0) {
          await new Promise((r) => window.setTimeout(r, 450));
          continue;
        }
        return null;
      }
      const bJson = JSON.parse(txt) as BRouterResponse;
      const rawCoords = bJson.features?.[0]?.geometry?.coordinates;
      if (!rawCoords || rawCoords.length < 2) return null;
      const coords: GeoPoint[] = rawCoords.map(([lon, lat]) => ({ lat, lon }));
      const eles = rawCoords.map(([, , e]) =>
        typeof e === 'number' && Number.isFinite(e) ? e : 0
      );
      return {
        coords,
        fallbackEles: eles.some((v) => v > 0) ? eles : undefined,
        label,
        viaGuided: Boolean(via),
      };
    } catch (err) {
      if (signal?.aborted) throw err;
      if (attempt === 0) {
        await new Promise((r) => window.setTimeout(r, 450));
        continue;
      }
      return null;
    }
  }
  return null;
}

/**
 * Zazna in zgladi očitne anomalije predorov/mostov v LiDAR/DEM profilu:
 * če višina na kratkem odseku (< 700 m) nenadoma skoči navzgor (> 17 %) ali navzdol (< -17 %)
 * in se nato takoj vrne nazaj na podobno raven (npr. predor pod hribom Kostanjevica),
 * linearno poveže vhod in izhod predora.
 */
function flattenTunnelBridgeSpikes(
  distances: number[],
  elevations: number[]
): number[] {
  const n = distances.length;
  if (n < 4) return elevations.slice();
  const out = elevations.slice();

  let i = 0;
  while (i < n - 2) {
    const dStep = distances[i + 1] - distances[i];
    const grade = dStep > 5 ? ((out[i + 1] - out[i]) / dStep) * 100 : 0;

    // Nenaden nemogoč skok navzgor (> 17 %, predor pod hribom) ali navzdol (< -17 %, viadukt nad globeljo)
    if (Math.abs(grade) > 17) {
      const sign = Math.sign(grade);
      const startEle = out[i];
      const startDist = distances[i];
      let exitIdx = -1;

      for (let j = i + 2; j < n; j++) {
        const span = distances[j] - startDist;
        if (span > 750) break;
        const diffFromStart = out[j] - startEle;
        // Ko se višina vrne nazaj proti vstopni ravni (zmeren naklon celotnega odseka < 8 %)
        const overallGrade = (diffFromStart / span) * 100;
        const prevDiff = out[j - 1] - startEle;
        if (
          Math.abs(overallGrade) < 8 &&
          sign * prevDiff > 6 &&
          sign * diffFromStart <= Math.abs(prevDiff) * 0.45
        ) {
          exitIdx = j;
          break;
        }
      }

      if (exitIdx > i + 1) {
        const totalSpan = Math.max(1e-6, distances[exitIdx] - distances[i]);
        const eStart = out[i];
        const eEnd = out[exitIdx];
        for (let k = i + 1; k < exitIdx; k++) {
          const t = (distances[k] - distances[i]) / totalSpan;
          out[k] = lerp(eStart, eEnd, t);
        }
        i = exitIdx;
        continue;
      }
    }
    i++;
  }

  return out;
}

function areRoutesTooSimilar(a: GeoPoint[], b: GeoPoint[]): boolean {
  if (a.length < 3 || b.length < 3) return false;
  const midA = a[Math.floor(a.length / 2)];
  const midB = b[Math.floor(b.length / 2)];
  const q1A = a[Math.floor(a.length / 3)];
  const q1B = b[Math.floor(b.length / 3)];
  const q3A = a[Math.floor((a.length * 2) / 3)];
  const q3B = b[Math.floor((b.length * 2) / 3)];
  return (
    haversineMeters(midA, midB) < 75 &&
    haversineMeters(q1A, q1B) < 75 &&
    haversineMeters(q3A, q3B) < 75
  );
}

/**
 * Izračuna več možnih kolesarskih poti A → B (do 3 različne alternative!),
 * vse pa opremi s čistimi Mapterhorn ARSO LiDAR / TINITALY višinami (brez SRTM špic!).
 */
export async function calculateCyclingRouteAlternatives(params: {
  start: PlaceResult;
  end: PlaceResult;
  profile: RouteProfile;
  smoothWindowMeters: number;
  offlineGraph?: RoadGraph | null;
  rideHistory?: RideHistoryManager | null;
  onProgress: (message: string, percent: number) => void;
  signal?: AbortSignal;
}): Promise<RouteAlternative[]> {
  const { start, end, profile, smoothWindowMeters, rideHistory, onProgress, signal } = params;
  const profileLabel =
    profile === 'mtb' ? 'Gozd / MTB' : profile === 'trekking' ? 'Makadam' : 'Cesta';
  onProgress(`Iščem možne poti (${profileLabel})…`, 15);

  let lastError: unknown = null;
  const routeName = `${start.name} → ${end.name}`;

  if (navigator.onLine) {
    // 1) Zaporedni BRouter klici z različnimi profili (alternativeidx=0 je hiter in ne sproži BRouter watchdog-a!).
    //    Če ima uporabnik naučene priljubljene poti v tem koridorju, dodamo še vodeno BRouter pot skozi njegovo običajno traso!
    const learnedVia = rideHistory?.findLearnedCorridorViaPoint(start, end) ?? null;

    const plan: Array<{ prof: RouteProfile; alt: number; label: string; via?: GeoPoint }> = [];
    if (learnedVia) {
      const viaProf: RouteProfile = profile === 'fastbike' ? 'fastbike' : 'mtb';
      plan.push({
        prof: viaProf,
        alt: 0,
        label: '★ Tvoja običajna pot',
        via: { lat: learnedVia.lat, lon: learnedVia.lon },
      });
    }

    if (profile === 'trekking') {
      plan.push(
        { prof: 'trekking', alt: 0, label: 'Makadam' },
        { prof: 'mtb', alt: 1, label: 'Kolesarska / poljska' },
        { prof: 'mtb', alt: 0, label: 'Gozdna / poljska' },
        { prof: 'fastbike', alt: 0, label: 'Cesta' }
      );
    } else if (profile === 'mtb') {
      plan.push(
        { prof: 'mtb', alt: 0, label: 'Gozd / MTB' },
        { prof: 'mtb', alt: 1, label: 'Kolesarska / MTB' },
        { prof: 'trekking', alt: 0, label: 'Makadam' },
        { prof: 'fastbike', alt: 0, label: 'Cesta' }
      );
    } else {
      plan.push(
        { prof: 'fastbike', alt: 0, label: 'Cesta' },
        { prof: 'trekking', alt: 0, label: 'Kolesarska' },
        { prof: 'mtb', alt: 1, label: 'Poljska / bližnjica' },
        { prof: 'fastbike', alt: 1, label: 'Cestna alternativa' }
      );
    }

    const unique: BRouterCandidate[] = [];
    const addIfUnique = (c: BRouterCandidate | null) => {
      if (!c) return;
      if (unique.some((u) => areRoutesTooSimilar(u.coords, c.coords))) return;
      unique.push(c);
    };

    for (let i = 0; i < plan.length && unique.length < 3; i++) {
      const step = plan[i];
      if (i > 0) {
        onProgress(`Iščem alternativo (${step.label})…`, 15 + i * 7);
        await new Promise((r) => window.setTimeout(r, 180));
      }
      const cand = await fetchBRouterCandidate(
        start,
        end,
        step.prof,
        step.alt,
        step.label,
        signal,
        step.via
      );
      addIfUnique(cand);
    }

    if (unique.length > 0) {
      // En sam hiter (~200 ms) Overpass klic za vse predore/mostove v območju vseh alternativnih poti!
      let south = Infinity;
      let north = -Infinity;
      let west = Infinity;
      let east = -Infinity;
      for (const u of unique) {
        for (const p of u.coords) {
          if (p.lat < south) south = p.lat;
          if (p.lat > north) north = p.lat;
          if (p.lon < west) west = p.lon;
          if (p.lon > east) east = p.lon;
        }
      }
      const tunnelSegs = await fetchTunnelsAndBridgesInBbox(
        { south, west, north, east },
        signal
      ).catch(() => []);

      const results: Array<RouteAlternative & { _rankScore: number; _origIdx: number }> = [];
      for (let i = 0; i < unique.length; i++) {
        const cand = unique[i];
        const route = await buildRouteWithElevation(
          routeName,
          cand.coords,
          [],
          'routed',
          smoothWindowMeters,
          (msg, pct) => {
            const base = Math.round((i / unique.length) * 75) + 20;
            onProgress(`${msg} (${i + 1}/${unique.length})`, Math.min(96, base + Math.round(pct * 0.2)));
          },
          signal,
          cand.fallbackEles,
          false,
          tunnelSegs
        );
        const affinity = rideHistory?.scoreRouteAffinity(route.points);
        const affPct = affinity?.affinityPct ?? 0;
        const avgWeight = affinity?.avgWeight ?? 0;
        // Kombinirana ocena: odstotek pokritosti × logaritemska utež števila prevozov (pot prevožena 10× vedno zmaga nad 1×!)
        const rankScore =
          affPct >= 25 ? affPct * (1 + Math.log2(1 + avgWeight)) : 0;
        results.push({
          id: `alt-${i}`,
          label: cand.label,
          route,
          affinityPct: affPct,
          affinityRides: Math.round(avgWeight / 3),
          isLearnedFavorite: Boolean(cand.viaGuided),
          _rankScore: rankScore,
          _origIdx: i,
        });
      }

      // Razvrsti poti po pogostosti prevozov (najbolj prevožena pot na 1. mesto)
      if (results.some((r) => r._rankScore > 0)) {
        results.sort((a, b) => {
          if (b._rankScore !== a._rankScore) return b._rankScore - a._rankScore;
          return a._origIdx - b._origIdx;
        });
        if ((results[0].affinityPct ?? 0) >= 30) {
          results[0].isLearnedFavorite = true;
        }
      }

      return results.map((r, i) => ({
        id: `alt-${i}`,
        label: r.label.startsWith('★')
          ? `Pot ${i + 1} · ${r.label}`
          : `Pot ${i + 1} · ${r.label}`,
        route: r.route,
        affinityPct: r.affinityPct,
        affinityRides: r.affinityRides,
        isLearnedFavorite: r.isLearnedFavorite,
      }));
    }

    // 2) Rezervni vir: OSRM bicycle (z alternatives=true) + Mapterhorn LiDAR višine
    onProgress('Poskušam rezervni usmerjevalnik (OSRM)…', 24);
    const coordPair = `${start.lon.toFixed(6)},${start.lat.toFixed(6)};${end.lon.toFixed(6)},${end.lat.toFixed(6)}`;
    let routeJson: OsrmRouteResponse | null = null;

    for (const base of OSRM_BIKE_ENDPOINTS) {
      try {
        const url = `${base}/${coordPair}?overview=full&geometries=geojson&steps=true&alternatives=true`;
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

    if (routeJson && routeJson.routes?.length) {
      let south = Infinity;
      let north = -Infinity;
      let west = Infinity;
      let east = -Infinity;
      for (const r of routeJson.routes.slice(0, 3)) {
        for (const [lon, lat] of r.geometry?.coordinates ?? []) {
          if (lat < south) south = lat;
          if (lat > north) north = lat;
          if (lon < west) west = lon;
          if (lon > east) east = lon;
        }
      }
      const tunnelSegs = Number.isFinite(south)
        ? await fetchTunnelsAndBridgesInBbox({ south, west, north, east }, signal).catch(
            () => []
          )
        : [];

      const results: RouteAlternative[] = [];
      for (let idx = 0; idx < Math.min(3, routeJson.routes.length); idx++) {
        const r = routeJson.routes[idx];
        if (!r.geometry?.coordinates?.length) continue;
        const coords: GeoPoint[] = r.geometry.coordinates.map(([lon, lat]) => ({
          lat,
          lon,
        }));
        const turnSteps: RouteTurnStep[] = [];
        for (const st of r.legs?.[0]?.steps ?? []) {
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
        const route = await buildRouteWithElevation(
          routeName,
          coords,
          turnSteps,
          'routed',
          smoothWindowMeters,
          onProgress,
          signal,
          undefined,
          false,
          tunnelSegs
        );
        results.push({
          id: `osrm-${idx}`,
          label: idx === 0 ? 'Pot 1 · Glavna' : `Pot ${idx + 1} · Alternativa`,
          route,
        });
      }
      if (results.length > 0) return results;
    }
  }

  // 3) Offline rezervna pot: A* po prenesenem offline grafu (IndexedDB).
  if (params.offlineGraph) {
    onProgress('Brez povezave — iščem pot po offline grafu…', 25);
    const offline = findOfflineGraphPath(params.offlineGraph, start, end);
    if (offline) {
      const route = await buildRouteWithElevation(
        `${start.name} → ${end.name} (offline)`,
        offline.coords,
        [],
        'offline-routed',
        smoothWindowMeters,
        onProgress,
        signal,
        offline.elevations,
        true
      );
      return [{ id: 'offline-0', label: 'Offline pot', route }];
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error('Izračun poti ni uspel. Preverite povezavo ali shranjene offline ploščice.');
}

/**
 * Hiter enojni preračun poti od trenutne GPS lokacije do cilja (za samodejni Auto-Reroute).
 */
export async function calculateQuickReroute(params: {
  from: GeoPoint;
  end: PlaceResult;
  profile: RouteProfile;
  smoothWindowMeters: number;
  offlineGraph?: RoadGraph | null;
  signal?: AbortSignal;
}): Promise<GpxRoute> {
  const { from, end, profile, smoothWindowMeters, offlineGraph, signal } = params;
  const startPlace: PlaceResult = {
    name: 'Trenutna lokacija',
    subtitle: `${from.lat.toFixed(4)}, ${from.lon.toFixed(4)}`,
    lat: from.lat,
    lon: from.lon,
  };
  const routeName = `Nova pot → ${end.name}`;
  const noop = () => {};

  if (navigator.onLine) {
    const cand =
      (await fetchBRouterCandidate(startPlace, end, profile, 0, 'Preračunana pot', signal)) ??
      (profile !== 'mtb'
        ? await fetchBRouterCandidate(startPlace, end, 'mtb', 0, 'Preračunana pot', signal)
        : null);

    if (cand) {
      let south = Infinity;
      let north = -Infinity;
      let west = Infinity;
      let east = -Infinity;
      for (const p of cand.coords) {
        if (p.lat < south) south = p.lat;
        if (p.lat > north) north = p.lat;
        if (p.lon < west) west = p.lon;
        if (p.lon > east) east = p.lon;
      }
      const tunnelSegs = Number.isFinite(south)
        ? await fetchTunnelsAndBridgesInBbox({ south, west, north, east }, signal).catch(
            () => []
          )
        : [];
      return buildRouteWithElevation(
        routeName,
        cand.coords,
        [],
        'routed',
        smoothWindowMeters,
        noop,
        signal,
        cand.fallbackEles,
        false,
        tunnelSegs
      );
    }
  }

  if (offlineGraph) {
    const offline = findOfflineGraphPath(offlineGraph, from, end);
    if (offline) {
      return buildRouteWithElevation(
        `${routeName} (offline)`,
        offline.coords,
        [],
        'offline-routed',
        smoothWindowMeters,
        noop,
        signal,
        offline.elevations,
        true
      );
    }
  }

  throw new Error('Samodejni preračun poti trenutno ni uspel.');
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
