import type {
  BranchOption,
  BranchOverlay,
  ClimbSnapshot,
  DirectedEdge,
  GeoPoint,
  GpxRoute,
  JunctionMarker,
  MatchInfo,
  NavInstruction,
  NavTurnType,
  ProfileRangeMode,
  ProfileSample,
  RoadGraph,
  RouteOverlayPoint,
  UpcomingJunction,
} from '../types';
import {
  bearingDeg,
  clamp,
  formatDistanceShort,
  formatSlNumber,
  haversineMeters,
  headingDiffDeg,
  lerp,
  projectPointToSegment,
  signedTurnDeg,
  smoothElevationsByDistance,
} from './geo';
import { queryNearbyEdges } from './graph';

const DEFAULT_LOOKAHEAD_METERS = 1500;
const CURRENT_GRADE_WINDOW = 50;
const ROAD_SMOOTH_WINDOW_METERS = 75;
const MIN_CLIMB_GAIN_DISPLAY_M = 20;
const MAX_SUMMIT_SCAN_METERS = 25000;

// Pragova za potrditev DEJANSKEGA vrha klanca (ClimbPro slog):
const SUMMIT_DESCENT_DROP_M = 25; // pravi spust ≥ 25 m pod vrhom
const SUMMIT_FLAT_PLATEAU_M = 350; // ali ≥ 350 m brez novega maksimuma (< 1,5 %)

export interface SummitLockState {
  lat: number;
  lon: number;
  ele: number;
  lastDistMeters: number;
}

interface PathPoint {
  dist: number;
  ele: number;
  lat: number;
  lon: number;
  nodeId?: string;
  edgeId?: string;
  bearing?: number;
}

interface ForwardTrace {
  points: PathPoint[];
  junctions: Array<{
    dist: number;
    nodeId: string;
    arrivingBearing: number;
    prevNodeId: string;
    selectedEdge: DirectedEdge;
    otherEdges: DirectedEdge[];
  }>;
  reachedDeadEnd: boolean;
}

function getHighwayPriority(highway: string): number {
  switch (highway) {
    case 'primary':
      return 7;
    case 'secondary':
      return 6;
    case 'tertiary':
      return 5;
    case 'unclassified':
      return 4;
    case 'residential':
      return 3;
    case 'cycleway':
      return 3;
    case 'track':
      return 2;
    case 'service':
      return 2;
    case 'path':
    case 'footway':
    case 'steps':
      return 1;
    default:
      return 1;
  }
}

export function matchPositionToGraph(
  graph: RoadGraph,
  lat: number,
  lon: number,
  headingDeg: number | null,
  preferredEdgeId?: string
): MatchInfo | null {
  let candidates = queryNearbyEdges(graph, lat, lon, 1);
  if (candidates.length === 0) {
    candidates = queryNearbyEdges(graph, lat, lon, 3);
  }
  if (candidates.length === 0) return null;

  let bestScore = Number.POSITIVE_INFINITY;
  let bestMatch: MatchInfo | null = null;

  for (const edge of candidates) {
    const a = graph.nodes.get(edge.from);
    const b = graph.nodes.get(edge.to);
    if (!a || !b) continue;

    const proj = projectPointToSegment({ lat, lon }, a, b);
    let score = proj.distMeters;

    if (headingDeg !== null && Number.isFinite(headingDeg)) {
      const diff = headingDiffDeg(headingDeg, edge.bearing);
      score += diff > 100 ? 60 + diff * 0.45 : diff * 0.35;
    }

    if (preferredEdgeId) {
      if (edge.id === preferredEdgeId) {
        score -= 10;
      } else {
        const prefEdge = graph.edges.get(preferredEdgeId);
        if (prefEdge && prefEdge.to === edge.from && edge.to !== prefEdge.from) {
          score -= 6;
        }
      }
    }

    if (score < bestScore) {
      bestScore = score;
      bestMatch = {
        edgeId: edge.id,
        t: proj.t,
        lat: proj.lat,
        lon: proj.lon,
        ele: lerp(a.ele, b.ele, proj.t),
        headingDeg: edge.bearing,
        lateralDistMeters: proj.distMeters,
      };
    }
  }

  return bestMatch;
}

function getForwardOptions(
  graph: RoadGraph,
  nodeId: string,
  prevNodeId: string,
  arrivingBearing: number
): DirectedEdge[] {
  const outs = graph.outEdges.get(nodeId) ?? [];
  return outs.filter((e) => {
    if (e.to === prevNodeId) return false;
    return headingDiffDeg(arrivingBearing, e.bearing) < 135;
  });
}

function pickDefaultEdge(
  graph: RoadGraph,
  options: DirectedEdge[],
  arrivingBearing: number,
  currentRoadName?: string,
  currentHighway?: string,
  getPointAffinity?: (lat: number, lon: number) => number
): DirectedEdge {
  if (options.length === 1) return options[0];

  const currPrio = currentHighway ? getHighwayPriority(currentHighway) : 3;
  let best = options[0];
  let bestScore = Number.POSITIVE_INFINITY;

  for (const edge of options) {
    const turn = headingDiffDeg(arrivingBearing, edge.bearing);
    let score = turn;

    // Močna prednost nadaljevanju iste poimenovane ceste.
    if (currentRoadName && edge.name && edge.name === currentRoadName) {
      score -= 35;
    }
    // Prednost podobnemu ali višjemu razredu ceste (da glavna cesta ne zavije na stezico).
    const prio = getHighwayPriority(edge.highway);
    if (prio === currPrio) score -= 12;
    else score -= prio * 2.5;

    // Naučena osebna prednost: če po tem odcepu pogosto kolesariš, mu daj prednost!
    if (getPointAffinity) {
      const a = graph.nodes.get(edge.from);
      const b = graph.nodes.get(edge.to);
      if (a && b) {
        const midLat = (a.lat + b.lat) * 0.5;
        const midLon = (a.lon + b.lon) * 0.5;
        const affinity = Math.max(
          getPointAffinity(midLat, midLon),
          getPointAffinity(b.lat, b.lon) * 0.9
        );
        if (affinity > 0.08) {
          score -= affinity * 36;
        }
      }
    }

    if (score < bestScore) {
      bestScore = score;
      best = edge;
    }
  }
  return best;
}

function traceForward(
  graph: RoadGraph,
  startEdge: DirectedEdge,
  startT: number,
  maxDistMeters: number,
  getPointAffinity?: (lat: number, lon: number) => number
): ForwardTrace {
  const a = graph.nodes.get(startEdge.from)!;
  const b = graph.nodes.get(startEdge.to)!;

  const startEle = lerp(a.ele, b.ele, startT);
  const startLat = lerp(a.lat, b.lat, startT);
  const startLon = lerp(a.lon, b.lon, startT);

  const points: PathPoint[] = [
    {
      dist: 0,
      ele: startEle,
      lat: startLat,
      lon: startLon,
      edgeId: startEdge.id,
      bearing: startEdge.bearing,
    },
  ];
  const junctions: ForwardTrace['junctions'] = [];

  let dist = startEdge.length * (1 - startT);
  let currNodeId = b.id;
  let prevNodeId = a.id;
  let arrivingBearing = startEdge.bearing;
  let currRoadName = startEdge.name;
  let currHighway = startEdge.highway;
  const visitedEdges = new Set<string>([startEdge.id]);

  points.push({
    dist,
    ele: b.ele,
    lat: b.lat,
    lon: b.lon,
    nodeId: b.id,
    edgeId: startEdge.id,
    bearing: startEdge.bearing,
  });

  let guard = 0;
  let reachedDeadEnd = false;
  while (dist < maxDistMeters && guard++ < 4000) {
    const options = getForwardOptions(graph, currNodeId, prevNodeId, arrivingBearing)
      .filter((e) => !visitedEdges.has(e.id));

    if (options.length === 0) {
      reachedDeadEnd = true;
      break;
    }

    const selected = pickDefaultEdge(
      graph,
      options,
      arrivingBearing,
      currRoadName,
      currHighway,
      getPointAffinity
    );

    if (options.length >= 2) {
      junctions.push({
        dist,
        nodeId: currNodeId,
        arrivingBearing,
        prevNodeId,
        selectedEdge: selected,
        otherEdges: options.filter((e) => e.id !== selected.id),
      });
    }

    const nextNode = graph.nodes.get(selected.to);
    if (!nextNode) {
      reachedDeadEnd = true;
      break;
    }

    dist += selected.length;
    visitedEdges.add(selected.id);
    prevNodeId = currNodeId;
    currNodeId = nextNode.id;
    arrivingBearing = selected.bearing;
    currRoadName = selected.name ?? currRoadName;
    currHighway = selected.highway;

    points.push({
      dist,
      ele: nextNode.ele,
      lat: nextNode.lat,
      lon: nextNode.lon,
      nodeId: nextNode.id,
      edgeId: selected.id,
      bearing: selected.bearing,
    });
  }

  return { points, junctions, reachedDeadEnd };
}

function traceBackward(
  graph: RoadGraph,
  startEdge: DirectedEdge,
  startT: number,
  maxDistMeters: number
): PathPoint[] {
  const a = graph.nodes.get(startEdge.from)!;
  const b = graph.nodes.get(startEdge.to)!;

  const points: PathPoint[] = [
    {
      dist: 0,
      ele: lerp(a.ele, b.ele, startT),
      lat: lerp(a.lat, b.lat, startT),
      lon: lerp(a.lon, b.lon, startT),
      edgeId: startEdge.id,
    },
  ];

  let dist = startEdge.length * startT;
  let currNodeId = a.id;
  let nextNodeId = b.id;
  let currBearing = startEdge.bearing;
  const visited = new Set<string>([startEdge.id]);

  points.push({
    dist: -dist,
    ele: a.ele,
    lat: a.lat,
    lon: a.lon,
    nodeId: a.id,
    edgeId: startEdge.id,
  });

  let guard = 0;
  while (dist < maxDistMeters && guard++ < 40) {
    const ins = (graph.inEdges.get(currNodeId) ?? []).filter(
      (e) => !visited.has(e.id) && e.from !== nextNodeId
    );
    if (ins.length === 0) break;

    let best = ins[0];
    let bestDiff = Number.POSITIVE_INFINITY;
    for (const e of ins) {
      const diff = headingDiffDeg(e.bearing, currBearing);
      if (diff < bestDiff) {
        bestDiff = diff;
        best = e;
      }
    }
    if (bestDiff > 125) break;

    const prevNode = graph.nodes.get(best.from);
    if (!prevNode) break;

    dist += best.length;
    visited.add(best.id);
    nextNodeId = currNodeId;
    currNodeId = prevNode.id;
    currBearing = best.bearing;

    points.push({
      dist: -dist,
      ele: prevNode.ele,
      lat: prevNode.lat,
      lon: prevNode.lon,
      nodeId: prevNode.id,
      edgeId: best.id,
    });
  }

  return points.reverse();
}

function interpolateEle(points: PathPoint[], targetDist: number): number {
  if (points.length === 0) return 0;
  if (targetDist <= points[0].dist) return points[0].ele;
  const last = points[points.length - 1];
  if (targetDist >= last.dist) return last.ele;

  let lo = 0;
  let hi = points.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid].dist <= targetDist) lo = mid;
    else hi = mid;
  }

  const p0 = points[lo];
  const p1 = points[hi];
  const span = p1.dist - p0.dist;
  if (span <= 1e-6) return p0.ele;
  return lerp(p0.ele, p1.ele, (targetDist - p0.dist) / span);
}

function interpolateCoordAtDist(points: PathPoint[], targetDist: number): GeoPoint {
  if (points.length === 0) return { lat: 0, lon: 0 };
  if (targetDist <= points[0].dist) return { lat: points[0].lat, lon: points[0].lon };
  const last = points[points.length - 1];
  if (targetDist >= last.dist) return { lat: last.lat, lon: last.lon };

  let lo = 0;
  let hi = points.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid].dist <= targetDist) lo = mid;
    else hi = mid;
  }
  const p0 = points[lo];
  const p1 = points[hi];
  const span = p1.dist - p0.dist;
  if (span <= 1e-6) return { lat: p0.lat, lon: p0.lon };
  const t = (targetDist - p0.dist) / span;
  return { lat: lerp(p0.lat, p1.lat, t), lon: lerp(p0.lon, p1.lon, t) };
}

/**
 * Trenutni naklon (%) iz zglajenega 50 m okna vzdolž poti (nikoli iz coords.altitude).
 */
function computeWindowGrade(
  points: PathPoint[],
  centerDist: number,
  windowMeters = CURRENT_GRADE_WINDOW
): number {
  if (points.length < 2) return 0;
  const minD = points[0].dist;
  const maxD = points[points.length - 1].dist;

  const d0 = clamp(centerDist - windowMeters * 0.5, minD, maxD);
  const d1 = clamp(centerDist + windowMeters * 0.5, minD, maxD);
  const span = d1 - d0;
  if (span < 5) return 0;

  const e0 = interpolateEle(points, d0);
  const e1 = interpolateEle(points, d1);
  return clamp(((e1 - e0) / span) * 100, -25, 28);
}

function resolveProfileRangeMeters(
  mode: ProfileRangeMode,
  summitDistMeters: number,
  remainingRouteMeters = 0
): number {
  if (mode === 'route') {
    if (remainingRouteMeters >= 200) {
      return Math.max(300, Math.ceil(remainingRouteMeters / 50) * 50);
    }
    if (summitDistMeters >= 200) {
      return clamp(Math.ceil(summitDistMeters / 100) * 100, 500, 25000);
    }
    return 3000;
  }
  if (mode === 'summit') {
    if (summitDistMeters >= 200) {
      return clamp(Math.ceil(summitDistMeters / 100) * 100, 500, 25000);
    }
    return DEFAULT_LOOKAHEAD_METERS;
  }
  return mode;
}

function buildLookaheadProfile(
  combinedPoints: PathPoint[],
  lookaheadMeters = DEFAULT_LOOKAHEAD_METERS
): ProfileSample[] {
  const maxForward = combinedPoints[combinedPoints.length - 1]?.dist ?? 0;
  const limit = Math.min(lookaheadMeters, maxForward);
  if (limit < 25) {
    const c0 = interpolateCoordAtDist(combinedPoints, 0);
    return [
      {
        distMeters: 0,
        ele: interpolateEle(combinedPoints, 0),
        gradePct: 0,
        lat: c0.lat,
        lon: c0.lon,
      },
    ];
  }

  // Prilagodi korak vzorčenja, da ima graf vedno ~55–75 gladkih točk ne glede na zoom.
  const step = Math.max(15, Math.round(limit / 64));
  const samples: ProfileSample[] = [];
  for (let d = 0; d <= limit; d += step) {
    const c = interpolateCoordAtDist(combinedPoints, d);
    samples.push({
      distMeters: d,
      ele: interpolateEle(combinedPoints, d),
      gradePct: computeWindowGrade(combinedPoints, d, CURRENT_GRADE_WINDOW),
      lat: c.lat,
      lon: c.lon,
    });
  }
  if (samples[samples.length - 1].distMeters < limit - 1) {
    const c = interpolateCoordAtDist(combinedPoints, limit);
    samples.push({
      distMeters: limit,
      ele: interpolateEle(combinedPoints, limit),
      gradePct: computeWindowGrade(combinedPoints, limit, CURRENT_GRADE_WINDOW),
      lat: c.lat,
      lon: c.lon,
    });
  }

  return samples;
}

/**
 * Poišče DEJANSKI vrh klanca po dvostopenjskem pravilu:
 * - sledi najvišji točki peakEle na poti naprej,
 * - vrh potrdi šele, ko za njim sledi:
 *   a) pravi spust ≥ 25 m pod peakEle, ALI
 *   b) ≥ 350 m brez preseganja peakEle s povprečnim naklonom < 1,5 %.
 */
function findSummitAlongPath(
  forwardPoints: PathPoint[],
  startDist = 0
): {
  remainingDist: number;
  remainingGain: number;
  peakEle: number;
  avgGrade: number;
  isDescent: boolean;
  reachedEndStillClimbing: boolean;
} {
  if (forwardPoints.length < 2) {
    return {
      remainingDist: 0,
      remainingGain: 0,
      peakEle: 0,
      avgGrade: 0,
      isDescent: false,
      reachedEndStillClimbing: false,
    };
  }

  const maxD = forwardPoints[forwardPoints.length - 1].dist;
  const startEle = interpolateEle(forwardPoints, startDist);
  const previewDist = Math.min(maxD, startDist + 220);
  const previewSpan = previewDist - startDist;
  const previewEle = interpolateEle(forwardPoints, previewDist);
  const previewGrade =
    previewSpan > 10 ? ((previewEle - startEle) / previewSpan) * 100 : 0;

  let peakEle = startEle;
  let peakDist = startDist;
  let startedClimbing = previewGrade >= 1.5;
  let confirmedSummit = false;

  for (let d = startDist + 25; d <= maxD; d += 25) {
    const e = interpolateEle(forwardPoints, d);
    if (e > peakEle + 0.3) {
      peakEle = e;
      peakDist = d;
      if (peakEle - startEle >= 12) startedClimbing = true;
    }

    const drop = peakEle - e;
    const distPastPeak = d - peakDist;

    // 1) Pravi spust ≥ 25 m za vrhom -> vrh je potrjen.
    if (startedClimbing && drop >= SUMMIT_DESCENT_DROP_M) {
      confirmedSummit = true;
      break;
    }

    // 2) Vsaj 350 m brez novega maksimuma in naklon ostane < 1,5 % -> vrh na platoju.
    if (startedClimbing && distPastPeak >= SUMMIT_FLAT_PLATEAU_M) {
      const avgAfterPeak = ((e - peakEle) / distPastPeak) * 100;
      if (avgAfterPeak < 1.5) {
        confirmedSummit = true;
        break;
      }
    }

    // Če sploh še nismo začeli klanca in gre pot očitno navzdol (> 15 m spusta v prvih 400 m).
    if (!startedClimbing && d - startDist >= 300 && startEle - e >= 12) {
      break;
    }
  }

  const remainingDist = Math.max(0, peakDist - startDist);
  const remainingGain = Math.max(0, peakEle - startEle);
  const avgGrade =
    remainingDist > 20 ? (remainingGain / remainingDist) * 100 : previewGrade;

  const reachedEndStillClimbing =
    startedClimbing && !confirmedSummit && maxD - peakDist < 200;

  return {
    remainingDist,
    remainingGain,
    peakEle,
    avgGrade,
    isDescent: !startedClimbing && previewGrade <= -1.2,
    reachedEndStillClimbing,
  };
}

function classifyTurn(signedDeg: number): {
  dir: 'straight' | 'left' | 'right';
  label: string;
} {
  if (Math.abs(signedDeg) < 22) {
    return { dir: 'straight', label: 'Naravnost' };
  }
  if (signedDeg > 0) {
    return { dir: 'right', label: 'Desno' };
  }
  return { dir: 'left', label: 'Levo' };
}

function turnTypeFromAngle(signedDeg: number): { type: NavTurnType; label: string } {
  const abs = Math.abs(signedDeg);
  if (abs < 20) return { type: 'straight', label: 'Naravnost' };
  if (signedDeg < 0) {
    if (abs < 45) return { type: 'slight-left', label: 'Rahlo levo' };
    if (abs < 105) return { type: 'left', label: 'Zavij levo' };
    return { type: 'sharp-left', label: 'Ostro levo' };
  }
  if (abs < 45) return { type: 'slight-right', label: 'Rahlo desno' };
  if (abs < 105) return { type: 'right', label: 'Zavij desno' };
  return { type: 'sharp-right', label: 'Ostro desno' };
}

function traceBranchCoords(
  graph: RoadGraph,
  fromNodeId: string,
  edge: DirectedEdge,
  maxDistMeters = 1400
): GeoPoint[] {
  const startNode = graph.nodes.get(fromNodeId);
  const endNode = graph.nodes.get(edge.to);
  if (!startNode || !endNode) return [];

  const coords: GeoPoint[] = [
    { lat: startNode.lat, lon: startNode.lon },
    { lat: endNode.lat, lon: endNode.lon },
  ];

  let dist = edge.length;
  let currId = endNode.id;
  let prevId = fromNodeId;
  let currBearing = edge.bearing;
  const seen = new Set<string>([edge.id]);

  while (dist < maxDistMeters) {
    const opts = getForwardOptions(graph, currId, prevId, currBearing).filter(
      (e) => !seen.has(e.id)
    );
    if (opts.length === 0) break;
    const nextEdge = pickDefaultEdge(graph, opts, currBearing, edge.name, edge.highway);
    const nextNode = graph.nodes.get(nextEdge.to);
    if (!nextNode) break;
    coords.push({ lat: nextNode.lat, lon: nextNode.lon });
    dist += nextEdge.length;
    seen.add(nextEdge.id);
    prevId = currId;
    currId = nextNode.id;
    currBearing = nextEdge.bearing;
  }

  return coords;
}

function summarizeBranchOption(
  graph: RoadGraph,
  fromNodeId: string,
  arrivingBearing: number,
  edge: DirectedEdge,
  isSelected: boolean
): BranchOption {
  const startNode = graph.nodes.get(fromNodeId)!;
  const endNode = graph.nodes.get(edge.to)!;
  const turnAngle = signedTurnDeg(arrivingBearing, edge.bearing);
  const { dir, label } = classifyTurn(turnAngle);

  const branchPoints: PathPoint[] = [
    { dist: 0, ele: startNode.ele, lat: startNode.lat, lon: startNode.lon },
    { dist: edge.length, ele: endNode.ele, lat: endNode.lat, lon: endNode.lon },
  ];

  let currDist = edge.length;
  let currNodeId = endNode.id;
  let currPrevId = fromNodeId;
  let currBearing = edge.bearing;
  const seen = new Set<string>([edge.id]);

  while (currDist < 3500) {
    const nextOpts = getForwardOptions(graph, currNodeId, currPrevId, currBearing)
      .filter((e) => !seen.has(e.id));
    if (nextOpts.length === 0) break;
    const nextEdge = pickDefaultEdge(graph, nextOpts, currBearing, edge.name, edge.highway);
    const nextNode = graph.nodes.get(nextEdge.to);
    if (!nextNode) break;
    currDist += nextEdge.length;
    seen.add(nextEdge.id);
    branchPoints.push({
      dist: currDist,
      ele: nextNode.ele,
      lat: nextNode.lat,
      lon: nextNode.lon,
    });
    currPrevId = currNodeId;
    currNodeId = nextNode.id;
    currBearing = nextEdge.bearing;
  }

  const sampleDist = Math.min(220, currDist);
  const sampleEle = interpolateEle(branchPoints, sampleDist);
  const previewGradePct =
    sampleDist > 15 ? ((sampleEle - startNode.ele) / sampleDist) * 100 : 0;

  const summit = findSummitAlongPath(branchPoints, 0);
  const isDescent = previewGradePct <= -1.0;

  let displayLabel = label;
  if (edge.branchLabel) {
    displayLabel = edge.branchLabel;
  } else if (isDescent && dir !== 'straight') {
    displayLabel = `${label} v spust`;
  } else if (dir === 'straight') {
    displayLabel = 'Naravnost';
  }

  const summary = isDescent
    ? `izhod v spust (${formatSlNumber(previewGradePct, 1)} %)`
    : summit.remainingDist >= 80
      ? `do vrha ${formatDistanceShort(summit.remainingDist)} (+${Math.round(summit.remainingGain)} m)`
      : `nadaljevanje (${formatSlNumber(previewGradePct, 1)} %)`;

  return {
    edgeId: edge.id,
    toNodeId: edge.to,
    label: displayLabel,
    turnDirection: dir,
    turnAngleDeg: turnAngle,
    isSelected,
    isDescent,
    previewGradePct,
    remainingDistMeters: summit.remainingDist,
    remainingGainMeters: summit.remainingGain,
    summary,
  };
}

function detectNextTurnAlongPath(
  points: PathPoint[],
  startDist: number,
  maxLookaheadMeters: number,
  minTurnDeg = 38
): NavInstruction | null {
  const endLimit = Math.min(
    points[points.length - 1]?.dist ?? 0,
    startDist + maxLookaheadMeters
  );
  if (endLimit - startDist < 80) return null;

  const span = 42;
  let bestTurn: { dist: number; angle: number } | null = null;

  for (let d = startDist + 40; d <= endLimit - span; d += 25) {
    const pBefore = interpolateCoordAtDist(points, d - span);
    const pCenter = interpolateCoordAtDist(points, d);
    const pAfter = interpolateCoordAtDist(points, d + span);
    const b1 = bearingDeg(pBefore, pCenter);
    const b2 = bearingDeg(pCenter, pAfter);
    const turn = signedTurnDeg(b1, b2);
    if (Math.abs(turn) >= minTurnDeg) {
      bestTurn = { dist: d - startDist, angle: turn };
      break;
    }
  }

  if (!bestTurn) return null;
  const info = turnTypeFromAngle(bestTurn.angle);
  return {
    type: info.type,
    distanceMeters: bestTurn.dist,
    title: info.label,
    subtitle: 'Sledi cesti',
    isJunction: false,
  };
}

/**
 * Če imamo zaklenjen vrh (Summit Lock), preveri ali je ta še vedno na poti naprej.
 * S tem zagotovimo strogo odštevanje proti 0 brez poskokov navzgor zaradi šuma GPS.
 */
function resolveLockedSummit(
  forwardPoints: PathPoint[],
  currentEle: number,
  fresh: ReturnType<typeof findSummitAlongPath>,
  lockRef: { current: SummitLockState | null }
): {
  remainingDist: number;
  remainingGain: number;
  summitPoint: GeoPoint | null;
} {
  const lock = lockRef.current;

  if (lock) {
    // Poišči zaklenjeni vrh na trenutni sledi naprej (znotraj 120 m bočnega odstopanja).
    let bestD = Infinity;
    let matchedDist = -1;
    for (const pt of forwardPoints) {
      const m = haversineMeters(pt, lock);
      if (m < bestD) {
        bestD = m;
        matchedDist = pt.dist;
      }
    }

    if (bestD <= 120 && matchedDist >= 15) {
      // Če smo še vedno na poti proti zaklenjenemu vrhu, ga ohrani (razen če je sveže zaznan vrh bistveno višji, npr. po nalaganju nove ploščice!).
      const freshMuchHigher =
        fresh.remainingGain > lock.ele - currentEle + 35 &&
        fresh.remainingDist > matchedDist + 250;

      if (!freshMuchHigher) {
        lock.lastDistMeters = matchedDist;
        return {
          remainingDist: matchedDist,
          remainingGain: Math.max(0, lock.ele - currentEle),
          summitPoint: { lat: lock.lat, lon: lock.lon },
        };
      }
    }
    // Vrh dosežen ali pa je kolesar zavil na drugo cesto -> odkleni.
    lockRef.current = null;
  }

  // Če smo na pravem vzponu (vsaj 20 m višincev in ≥ 120 m do vrha), zakleni nov vrh.
  if (
    !fresh.isDescent &&
    fresh.remainingGain >= MIN_CLIMB_GAIN_DISPLAY_M &&
    fresh.remainingDist >= 120
  ) {
    const coord = interpolateCoordAtDist(forwardPoints, fresh.remainingDist);
    lockRef.current = {
      lat: coord.lat,
      lon: coord.lon,
      ele: fresh.peakEle,
      lastDistMeters: fresh.remainingDist,
    };
    return {
      remainingDist: fresh.remainingDist,
      remainingGain: fresh.remainingGain,
      summitPoint: coord,
    };
  }

  // Pod pragom 20 m višincev ne prikazuj lažnih mini-klancev na ravnini!
  if (fresh.remainingGain < MIN_CLIMB_GAIN_DISPLAY_M) {
    return { remainingDist: 0, remainingGain: 0, summitPoint: null };
  }

  const fallbackCoord =
    fresh.remainingDist >= 40
      ? interpolateCoordAtDist(forwardPoints, fresh.remainingDist)
      : null;

  return {
    remainingDist: fresh.isDescent ? 0 : fresh.remainingDist,
    remainingGain: fresh.isDescent ? 0 : fresh.remainingGain,
    summitPoint: fallbackCoord,
  };
}

export function evaluateGraphPosition(
  graph: RoadGraph,
  params: {
    lat: number;
    lon: number;
    headingDeg: number | null;
    speedKmh: number;
    preferredEdgeId?: string;
    profileRange?: ProfileRangeMode;
    summitLockRef: { current: SummitLockState | null };
    getPointAffinity?: (lat: number, lon: number) => number;
  }
): ClimbSnapshot | null {
  const match = matchPositionToGraph(
    graph,
    params.lat,
    params.lon,
    params.headingDeg,
    params.preferredEdgeId
  );
  if (!match) return null;

  const edge = graph.edges.get(match.edgeId);
  if (!edge) return null;

  const backward = traceBackward(graph, edge, match.t, 150);
  const forward = traceForward(
    graph,
    edge,
    match.t,
    MAX_SUMMIT_SCAN_METERS,
    params.getPointAffinity
  );

  const rawCombined: PathPoint[] = [
    ...backward.slice(0, -1),
    ...forward.points,
  ];

  // 75 m dvoprehodno glajenje višine vzdolž ceste (odpravi kratke špice tudi v Prosti vožnji!).
  const dists = rawCombined.map((p) => p.dist);
  const rawEles = rawCombined.map((p) => p.ele);
  const smoothedEles = smoothElevationsByDistance(
    dists,
    rawEles,
    ROAD_SMOOTH_WINDOW_METERS
  );
  const combined: PathPoint[] = rawCombined.map((p, i) => ({
    ...p,
    ele: smoothedEles[i],
  }));
  const smoothForward = combined.slice(backward.length - 1);
  const smoothedCurrentEle = interpolateEle(combined, 0);

  const currentGradePct = computeWindowGrade(combined, 0, CURRENT_GRADE_WINDOW);
  const freshSummit = findSummitAlongPath(smoothForward, 0);
  const locked = resolveLockedSummit(
    smoothForward,
    smoothedCurrentEle,
    freshSummit,
    params.summitLockRef
  );

  const profileRangeMeters = resolveProfileRangeMeters(
    params.profileRange ?? 1500,
    locked.remainingDist
  );
  const profile = buildLookaheadProfile(combined, profileRangeMeters);

  let status: ClimbSnapshot['status'] = 'flat';
  if (
    locked.remainingGain >= MIN_CLIMB_GAIN_DISPLAY_M &&
    (currentGradePct >= 2.0 || currentGradePct > -0.5)
  ) {
    status = 'climb';
  } else if (currentGradePct >= 3.0) {
    status = 'climb';
  } else if (currentGradePct <= -2.2) {
    status = 'descent';
  }

  // Varčna analiza odcepov: podrobno izračunaj le prva 2 najbližja odcepa (prihrani ~80 % CPU!).
  let upcomingJunction: UpcomingJunction | null = null;
  const junctionMarkers: JunctionMarker[] = [];
  const branchOverlays: BranchOverlay[] = [];
  let detailedCount = 0;

  for (const j of forward.junctions) {
    if (j.dist > Math.max(profileRangeMeters, DEFAULT_LOOKAHEAD_METERS)) break;
    if (j.dist < 2) continue;

    if (detailedCount < 2) {
      detailedCount++;
      const mainOpt = summarizeBranchOption(
        graph,
        j.nodeId,
        j.arrivingBearing,
        j.selectedEdge,
        true
      );
      const altOpts = j.otherEdges
        .slice(0, 2)
        .map((alt) =>
          summarizeBranchOption(graph, j.nodeId, j.arrivingBearing, alt, false)
        );

      for (let i = 0; i < altOpts.length; i++) {
        const coords = traceBranchCoords(graph, j.nodeId, j.otherEdges[i], 900);
        if (coords.length >= 2) {
          branchOverlays.push({
            coords,
            isDescent: altOpts[i]?.isDescent ?? false,
            label: altOpts[i]?.label ?? 'Odcep',
          });
        }
      }

      const primaryAlt = altOpts[0];
      const hasDescentAlt = altOpts.some((a) => a.isDescent);

      if (j.dist <= profileRangeMeters) {
        junctionMarkers.push({
          distMeters: j.dist,
          nodeId: j.nodeId,
          label: primaryAlt ? primaryAlt.label : 'Odcep',
          isDescentExit: hasDescentAlt,
        });
      }

      if (!upcomingJunction && primaryAlt && j.dist <= DEFAULT_LOOKAHEAD_METERS) {
        const turnPrefix =
          primaryAlt.turnDirection === 'right'
            ? 'Desno'
            : primaryAlt.turnDirection === 'left'
              ? 'Levo'
              : 'Naravnost';
        const warningText = primaryAlt.isDescent
          ? `${turnPrefix}: izhod v spust po ${formatDistanceShort(j.dist)} (${formatSlNumber(primaryAlt.previewGradePct, 1)} %)`
          : `${turnPrefix}: ${primaryAlt.summary} čez ${formatDistanceShort(j.dist)}`;

        upcomingJunction = {
          nodeId: j.nodeId,
          distanceMeters: j.dist,
          mainOption: mainOpt,
          altOptions: altOpts,
          warningText,
        };
      }
    } else if (j.dist <= profileRangeMeters && junctionMarkers.length < 5) {
      junctionMarkers.push({
        distMeters: j.dist,
        nodeId: j.nodeId,
        label: 'Odcep',
        isDescentExit: false,
      });
    }
  }

  // Izriši CELOTNO barvno linijo do DEJANSKEGA vrha klanca (ali vsaj 2,2 km naprej).
  const overlayLimit = Math.min(
    MAX_SUMMIT_SCAN_METERS,
    Math.max(2200, locked.remainingDist + 200)
  );
  const routeOverlay: RouteOverlayPoint[] = combined
    .filter((p) => p.dist >= -120 && p.dist <= overlayLimit)
    .map((p) => ({
      lat: p.lat,
      lon: p.lon,
      gradePct: computeWindowGrade(combined, p.dist, CURRENT_GRADE_WINDOW),
    }));

  // Navigacijski napotek (naslednji zavoj / odcep / vrh).
  let nextTurn: NavInstruction | null = null;
  if (upcomingJunction) {
    const m = upcomingJunction.mainOption;
    const alt = upcomingJunction.altOptions[0];
    const tType: NavTurnType =
      m.turnDirection === 'straight'
        ? 'straight'
        : turnTypeFromAngle(m.turnAngleDeg).type;
    nextTurn = {
      type: tType,
      distanceMeters: upcomingJunction.distanceMeters,
      title: m.label,
      subtitle: alt
        ? alt.isDescent
          ? `${alt.label} (${formatSlNumber(alt.previewGradePct, 1)} %)`
          : alt.label
        : m.summary,
      isDescentExit: m.isDescent,
      isJunction: true,
    };
  } else {
    nextTurn = detectNextTurnAlongPath(
      smoothForward,
      0,
      DEFAULT_LOOKAHEAD_METERS,
      42
    );
    if (!nextTurn && locked.remainingDist > 20 && locked.remainingGain >= MIN_CLIMB_GAIN_DISPLAY_M) {
      nextTurn = {
        type: 'summit',
        distanceMeters: locked.remainingDist,
        title: 'Vrh klanca',
        subtitle: `+${Math.round(locked.remainingGain)} m preostalo`,
      };
    } else if (!nextTurn) {
      nextTurn = {
        type: 'straight',
        distanceMeters: Math.min(
          DEFAULT_LOOKAHEAD_METERS,
          smoothForward[smoothForward.length - 1]?.dist ?? 0
        ),
        title: 'Sledi poti',
        subtitle: edge.name || graph.name,
      };
    }
  }

  return {
    mode: 'local',
    status,
    lat: match.lat,
    lon: match.lon,
    ele: smoothedCurrentEle,
    headingDeg: match.headingDeg,
    speedKmh: params.speedKmh,
    currentGradePct,
    remainingDistMeters: locked.remainingDist,
    remainingGainMeters: locked.remainingGain,
    profile,
    profileRangeMeters,
    junctionMarkers,
    upcomingJunction,
    nextTurn,
    routeOverlay,
    branchOverlays,
    summitPoint: locked.summitPoint,
    reachedBoundaryWhileClimbing:
      freshSummit.reachedEndStillClimbing && forward.reachedDeadEnd,
    activeClimbIndex: 0,
    totalClimbs: 0,
    climbName: edge.name || 'Prosta vožnja',
    progressDistMeters: 0,
    totalRouteDistMeters: locked.remainingDist,
    matchedEdgeId: edge.id,
    lateralDistMeters: match.lateralDistMeters,
    offRoute: match.lateralDistMeters > 85,
  };
}

export function matchPositionToRoute(
  route: GpxRoute,
  lat: number,
  lon: number
): { distMeters: number; lateralDistMeters: number } {
  const pts = route.points;
  let bestDist = Number.POSITIVE_INFINITY;
  let bestRouteDist = 0;
  for (let i = 0; i < pts.length - 1; i++) {
    const proj = projectPointToSegment({ lat, lon }, pts[i], pts[i + 1]);
    if (proj.distMeters < bestDist) {
      bestDist = proj.distMeters;
      bestRouteDist = lerp(pts[i].dist, pts[i + 1].dist, proj.t);
    }
  }
  return { distMeters: bestRouteDist, lateralDistMeters: bestDist };
}

export function evaluateGpxPosition(
  route: GpxRoute,
  distanceMeters: number,
  speedKmh: number,
  profileRange: ProfileRangeMode = 1500
): ClimbSnapshot {
  const d = clamp(distanceMeters, 0, route.totalDist);
  const pts = route.points;

  let lo = 0;
  let hi = pts.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (pts[mid].dist <= d) lo = mid;
    else hi = mid;
  }

  const p0 = pts[lo];
  const p1 = pts[Math.min(lo + 1, pts.length - 1)];
  const span = Math.max(1e-6, p1.dist - p0.dist);
  const t = clamp((d - p0.dist) / span, 0, 1);

  const lat = lerp(p0.lat, p1.lat, t);
  const lon = lerp(p0.lon, p1.lon, t);
  const ele = lerp(p0.ele, p1.ele, t);

  const sampleEleAtRoute = (targetD: number): number => {
    const clampedD = clamp(targetD, 0, route.totalDist);
    let l = 0;
    let r = pts.length - 1;
    while (l + 1 < r) {
      const m = (l + r) >> 1;
      if (pts[m].dist <= clampedD) l = m;
      else r = m;
    }
    const a = pts[l];
    const b = pts[Math.min(l + 1, pts.length - 1)];
    const s = b.dist - a.dist;
    return s > 1e-6 ? lerp(a.ele, b.ele, (clampedD - a.dist) / s) : a.ele;
  };

  const gradeAtRoute = (centerD: number): number => {
    const d0 = clamp(centerD - CURRENT_GRADE_WINDOW * 0.5, 0, route.totalDist);
    const d1 = clamp(centerD + CURRENT_GRADE_WINDOW * 0.5, 0, route.totalDist);
    const s = d1 - d0;
    if (s < 5) return 0;
    return clamp(((sampleEleAtRoute(d1) - sampleEleAtRoute(d0)) / s) * 100, -25, 28);
  };

  const currentGradePct = gradeAtRoute(d);

  const activeClimb = route.climbs.find(
    (c) => d >= c.startDist - 30 && d <= c.endDist + 20
  );
  const nextClimb = route.climbs.find((c) => c.startDist > d);

  let remainingDistMeters = 0;
  let remainingGainMeters = 0;
  let status: ClimbSnapshot['status'] = 'flat';
  let activeClimbIndex = 0;
  let climbName = route.name;

  if (activeClimb) {
    status = 'climb';
    activeClimbIndex = activeClimb.index;
    climbName = activeClimb.name;
    remainingDistMeters = Math.max(0, activeClimb.endDist - d);
    remainingGainMeters = Math.max(0, activeClimb.endEle - ele);
  } else {
    if (currentGradePct >= 3.0) status = 'climb';
    else if (currentGradePct <= -2.2) status = 'descent';

    if (nextClimb && nextClimb.startDist - d <= DEFAULT_LOOKAHEAD_METERS) {
      climbName = `Naslednji klanec čez ${formatDistanceShort(nextClimb.startDist - d)}`;
    }
  }

  const sampleCoordAtRoute = (targetD: number): GeoPoint => {
    const clampedD = clamp(targetD, 0, route.totalDist);
    let l = 0;
    let r = pts.length - 1;
    while (l + 1 < r) {
      const m = (l + r) >> 1;
      if (pts[m].dist <= clampedD) l = m;
      else r = m;
    }
    const a = pts[l];
    const b = pts[Math.min(l + 1, pts.length - 1)];
    const s = b.dist - a.dist;
    const rt = s > 1e-6 ? (clampedD - a.dist) / s : 0;
    return { lat: lerp(a.lat, b.lat, rt), lon: lerp(a.lon, b.lon, rt) };
  };

  const summitSpanForProfile = activeClimb
    ? remainingDistMeters
    : nextClimb
      ? Math.max(0, nextClimb.endDist - d)
      : 0;
  const remainingRouteMeters = Math.max(0, route.totalDist - d);
  const profileRangeMeters = resolveProfileRangeMeters(
    profileRange,
    summitSpanForProfile,
    remainingRouteMeters
  );
  const limit = Math.min(profileRangeMeters, remainingRouteMeters);
  const targetSamples = limit > 5000 ? 140 : limit > 2500 ? 100 : 72;
  const step = Math.max(15, Math.round(Math.max(100, limit) / targetSamples));
  const profile: ProfileSample[] = [];
  for (let offset = 0; offset <= limit; offset += step) {
    const c = sampleCoordAtRoute(d + offset);
    profile.push({
      distMeters: offset,
      ele: sampleEleAtRoute(d + offset),
      gradePct: gradeAtRoute(d + offset),
      lat: c.lat,
      lon: c.lon,
    });
  }
  if (profile.length === 0 || profile[profile.length - 1].distMeters < Math.max(0, limit - 1)) {
    const endOffset = Math.max(0, limit);
    const c = sampleCoordAtRoute(d + endOffset);
    profile.push({
      distMeters: endOffset,
      ele: sampleEleAtRoute(d + endOffset),
      gradePct: gradeAtRoute(d + endOffset),
      lat: c.lat,
      lon: c.lon,
    });
  }

  // Izriši CELOTNO načrtovano / GPX pot obarvano po naklonu vse do cilja!
  const routeOverlay: RouteOverlayPoint[] = [];
  const ovStart = Math.max(0, d - 120);
  const ovEnd = route.totalDist;
  const ovSpan = Math.max(1, ovEnd - ovStart);
  const ovStep = Math.max(35, Math.ceil(ovSpan / 600));
  for (let od = ovStart; od <= ovEnd; od += ovStep) {
    let l = 0;
    let r = pts.length - 1;
    while (l + 1 < r) {
      const m = (l + r) >> 1;
      if (pts[m].dist <= od) l = m;
      else r = m;
    }
    const a = pts[l];
    const b = pts[Math.min(l + 1, pts.length - 1)];
    const s = b.dist - a.dist;
    const rt = s > 1e-6 ? (od - a.dist) / s : 0;
    routeOverlay.push({
      lat: lerp(a.lat, b.lat, rt),
      lon: lerp(a.lon, b.lon, rt),
      gradePct: gradeAtRoute(od),
    });
  }
  // Vedno zaključi točno na ciljni točki
  if (pts.length > 0) {
    const endPt = pts[pts.length - 1];
    routeOverlay.push({
      lat: endPt.lat,
      lon: endPt.lon,
      gradePct: gradeAtRoute(ovEnd),
    });
  }

  // Navigacijski koraki (OSRM koraki ali geometrijska detekcija).
  let nextTurn: NavInstruction | null = null;
  if (route.turnSteps && route.turnSteps.length > 0) {
    const nextStep = route.turnSteps.find((st) => st.distMeters > d + 12);
    if (nextStep) {
      nextTurn = {
        type: nextStep.type,
        distanceMeters: Math.max(0, nextStep.distMeters - d),
        title: nextStep.title,
        subtitle: nextStep.roadName || route.name,
        isJunction: true,
      };
    }
  }

  if (!nextTurn) {
    const gpxForwardPts: PathPoint[] = pts
      .filter((p) => p.dist >= d && p.dist <= d + DEFAULT_LOOKAHEAD_METERS + 100)
      .map((p) => ({
        dist: p.dist - d,
        ele: p.ele,
        lat: p.lat,
        lon: p.lon,
      }));
    nextTurn = detectNextTurnAlongPath(gpxForwardPts, 0, DEFAULT_LOOKAHEAD_METERS, 36);
  }

  let summitPoint: GeoPoint | null = null;
  const climbForSummitMarker = activeClimb ?? nextClimb;
  if (climbForSummitMarker) {
    const summitCoord = pts.find((p) => p.dist >= climbForSummitMarker.endDist);
    if (summitCoord) summitPoint = { lat: summitCoord.lat, lon: summitCoord.lon };
  }
  const destinationPoint: GeoPoint | null =
    pts.length > 0 ? { lat: pts[pts.length - 1].lat, lon: pts[pts.length - 1].lon } : null;

  if (!nextTurn) {
    if (activeClimb) {
      nextTurn = {
        type: 'summit',
        distanceMeters: remainingDistMeters,
        title: `Vrh (${activeClimb.name})`,
        subtitle: `+${Math.round(remainingGainMeters)} m do vrha`,
      };
    } else if (nextClimb && nextClimb.startDist - d <= DEFAULT_LOOKAHEAD_METERS) {
      nextTurn = {
        type: 'straight',
        distanceMeters: nextClimb.startDist - d,
        title: `Začetek: ${nextClimb.name}`,
        subtitle: `+${Math.round(nextClimb.gainMeters)} m (${formatSlNumber(nextClimb.avgGrade, 1)} %)`,
      };
    } else {
      nextTurn = {
        type: 'straight',
        distanceMeters: Math.max(0, route.totalDist - d),
        title: 'Sledi poti',
        subtitle: route.name,
      };
    }
  }

  return {
    mode: 'gpx',
    status,
    lat,
    lon,
    ele,
    headingDeg: p0.bearing,
    speedKmh,
    currentGradePct,
    remainingDistMeters,
    remainingGainMeters,
    profile,
    profileRangeMeters,
    junctionMarkers: [],
    upcomingJunction: null,
    nextTurn,
    routeOverlay,
    branchOverlays: [],
    summitPoint,
    destinationPoint,
    activeClimbIndex,
    totalClimbs: route.climbs.length,
    climbName,
    progressDistMeters: d,
    totalRouteDistMeters: route.totalDist,
    gpxClimbs: route.climbs,
  };
}
