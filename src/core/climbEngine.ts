import type {
  BranchOption,
  BranchOverlay,
  ClimbSnapshot,
  DataMode,
  DirectedEdge,
  GeoPoint,
  GpxRoute,
  JunctionMarker,
  MatchInfo,
  NavInstruction,
  NavTurnType,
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
  headingDiffDeg,
  lerp,
  projectPointToSegment,
  signedTurnDeg,
} from './geo';
import { queryNearbyEdges } from './graph';

const LOOKAHEAD_METERS = 1500;
const PROFILE_STEP_METERS = 25;
const CURRENT_GRADE_WINDOW = 50;
const MAX_SUMMIT_SCAN_METERS = 12000;

interface PathPoint {
  dist: number; // razdalja od trenutne pozicije (m)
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
}

function getHighwayPriority(highway: string): number {
  switch (highway) {
    case 'primary':
      return 6;
    case 'secondary':
      return 5;
    case 'tertiary':
      return 4;
    case 'unclassified':
      return 3;
    case 'residential':
      return 2;
    case 'cycleway':
      return 2;
    case 'track':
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
  if (candidates.length === 0) {
    // Fallback za zelo oddaljene ali majhne grafe.
    candidates = Array.from(graph.edges.values());
  }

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
      // Močno kaznuj nasprotno smer vožnje, rahlo kaznuj bočne ceste.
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
  const filtered = outs.filter((e) => {
    if (e.to === prevNodeId) return false;
    return headingDiffDeg(arrivingBearing, e.bearing) < 135;
  });
  return filtered;
}

function pickDefaultEdge(
  options: DirectedEdge[],
  arrivingBearing: number
): DirectedEdge {
  if (options.length === 1) return options[0];

  let best = options[0];
  let bestScore = Number.POSITIVE_INFINITY;

  for (const edge of options) {
    const turn = headingDiffDeg(arrivingBearing, edge.bearing);
    let score = turn;
    // Rahla prednost glavni testni veji (v Načinu A) in višjemu rangu ceste.
    if (edge.isMainTestBranch) score -= 28;
    score -= getHighwayPriority(edge.highway) * 3;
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
  preferredTurns: Map<string, string>,
  overrideFirstChoice?: { nodeId: string; edgeId: string }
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
  while (dist < maxDistMeters && guard++ < 400) {
    const options = getForwardOptions(graph, currNodeId, prevNodeId, arrivingBearing)
      .filter((e) => !visitedEdges.has(e.id));

    if (options.length === 0) break;

    let selected: DirectedEdge | undefined;
    if (overrideFirstChoice && overrideFirstChoice.nodeId === currNodeId) {
      selected = options.find((e) => e.id === overrideFirstChoice.edgeId);
    }
    if (!selected) {
      const userChoiceEdgeId = preferredTurns.get(currNodeId);
      if (userChoiceEdgeId) {
        selected = options.find((e) => e.id === userChoiceEdgeId);
      }
    }
    if (!selected) {
      selected = pickDefaultEdge(options, arrivingBearing);
    }

    if (options.length >= 2) {
      junctions.push({
        dist,
        nodeId: currNodeId,
        arrivingBearing,
        prevNodeId,
        selectedEdge: selected,
        otherEdges: options.filter((e) => e.id !== selected!.id),
      });
    }

    const nextNode = graph.nodes.get(selected.to);
    if (!nextNode) break;

    dist += selected.length;
    visitedEdges.add(selected.id);
    prevNodeId = currNodeId;
    currNodeId = nextNode.id;
    arrivingBearing = selected.bearing;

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

  return { points, junctions };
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

    // Izberi najbolj raven prihodnji segment nazaj.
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

/**
 * Izračuna trenutni naklon (%) iz zglajenega 50 m okna vzdolž poti
 * (nikoli iz surove GPS višine coords.altitude).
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

  // Vzemi povprečni naklon z rahlim uteženjem vmesnih vzorcev za stabilnost.
  const e0 = interpolateEle(points, d0);
  const e1 = interpolateEle(points, d1);
  return clamp(((e1 - e0) / span) * 100, -25, 28);
}

function buildLookaheadProfile(
  combinedPoints: PathPoint[],
  lookaheadMeters = LOOKAHEAD_METERS
): ProfileSample[] {
  const maxForward = combinedPoints[combinedPoints.length - 1]?.dist ?? 0;
  const limit = Math.min(lookaheadMeters, maxForward);
  if (limit < 25) {
    return [
      { distMeters: 0, ele: interpolateEle(combinedPoints, 0), gradePct: 0 },
    ];
  }

  const samples: ProfileSample[] = [];
  for (let d = 0; d <= limit; d += PROFILE_STEP_METERS) {
    samples.push({
      distMeters: d,
      ele: interpolateEle(combinedPoints, d),
      gradePct: computeWindowGrade(combinedPoints, d, CURRENT_GRADE_WINDOW),
    });
  }
  if (samples[samples.length - 1].distMeters < limit - 1) {
    samples.push({
      distMeters: limit,
      ele: interpolateEle(combinedPoints, limit),
      gradePct: computeWindowGrade(combinedPoints, limit, CURRENT_GRADE_WINDOW),
    });
  }

  return samples;
}

function findSummitAlongPath(
  forwardPoints: PathPoint[],
  startDist = 0
): {
  remainingDist: number;
  remainingGain: number;
  avgGrade: number;
  isDescent: boolean;
} {
  if (forwardPoints.length < 2) {
    return { remainingDist: 0, remainingGain: 0, avgGrade: 0, isDescent: false };
  }

  const startEle = interpolateEle(forwardPoints, startDist);
  const previewDist = Math.min(
    forwardPoints[forwardPoints.length - 1].dist,
    startDist + 180
  );
  const previewSpan = previewDist - startDist;
  const previewEle = interpolateEle(forwardPoints, previewDist);
  const previewGrade =
    previewSpan > 10 ? ((previewEle - startEle) / previewSpan) * 100 : 0;

  // Sledi maksimumu višine, dokler pot občutno ne pade (konec klanca).
  let peakEle = startEle;
  let peakDist = startDist;
  let startedClimbing = previewGrade >= 1.5;

  for (let d = startDist + 20; d <= forwardPoints[forwardPoints.length - 1].dist; d += 20) {
    const e = interpolateEle(forwardPoints, d);
    if (e > peakEle + 0.2) {
      peakEle = e;
      peakDist = d;
      if (peakEle - startEle >= 8) startedClimbing = true;
    }

    const drop = peakEle - e;
    const distPastPeak = d - peakDist;

    if (startedClimbing && drop >= 8 && distPastPeak >= 60) {
      break;
    }
    if (startedClimbing && drop >= 4 && distPastPeak >= 140) {
      break;
    }
    if (!startedClimbing && d - startDist >= 220 && e < startEle - 3) {
      break;
    }
  }

  const remainingDist = Math.max(0, peakDist - startDist);
  const remainingGain = Math.max(0, peakEle - startEle);
  const avgGrade =
    remainingDist > 20 ? (remainingGain / remainingDist) * 100 : previewGrade;

  return {
    remainingDist,
    remainingGain,
    avgGrade,
    isDescent: !startedClimbing && previewGrade <= -1.2,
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

function summarizeBranchOption(
  graph: RoadGraph,
  fromNodeId: string,
  _prevNodeId: string,
  arrivingBearing: number,
  edge: DirectedEdge,
  isSelected: boolean
): BranchOption {
  const startNode = graph.nodes.get(fromNodeId)!;
  const endNode = graph.nodes.get(edge.to)!;
  const turnAngle = signedTurnDeg(arrivingBearing, edge.bearing);
  const { dir, label } = classifyTurn(turnAngle);

  // Sledi veji naprej do 6 km za natančno oceno (ali gre v spust ali na vrh).
  const branchPoints: PathPoint[] = [
    { dist: 0, ele: startNode.ele, lat: startNode.lat, lon: startNode.lon },
    { dist: edge.length, ele: endNode.ele, lat: endNode.lat, lon: endNode.lon },
  ];

  let currDist = edge.length;
  let currNodeId = endNode.id;
  let currPrevId = fromNodeId;
  let currBearing = edge.bearing;
  const seen = new Set<string>([edge.id]);

  while (currDist < 6000) {
    const nextOpts = getForwardOptions(graph, currNodeId, currPrevId, currBearing)
      .filter((e) => !seen.has(e.id));
    if (nextOpts.length === 0) break;
    const nextEdge = pickDefaultEdge(nextOpts, currBearing);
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

  // Izračunaj začetni naklon te veje (prvih ~220 m).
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

function traceBranchCoords(
  graph: RoadGraph,
  fromNodeId: string,
  prevNodeId: string,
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
  let prevId = prevNodeId;
  let currBearing = edge.bearing;
  const seen = new Set<string>([edge.id]);

  // Izogibaj se takojšnjemu U-zavoju nazaj proti glavnemu vozlišču
  prevId = fromNodeId;
  while (dist < maxDistMeters) {
    const opts = getForwardOptions(graph, currId, prevId, currBearing).filter(
      (e) => !seen.has(e.id)
    );
    if (opts.length === 0) break;
    const nextEdge = pickDefaultEdge(opts, currBearing);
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

export function evaluateGraphPosition(
  graph: RoadGraph,
  mode: Extract<DataMode, 'test' | 'local'>,
  params: {
    lat: number;
    lon: number;
    headingDeg: number | null;
    speedKmh: number;
    preferredTurns: Map<string, string>;
    preferredEdgeId?: string;
    progressDistMeters?: number;
    totalRouteDistMeters?: number;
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
    params.preferredTurns
  );

  const combined: PathPoint[] = [
    ...backward.slice(0, -1),
    ...forward.points,
  ];

  const currentGradePct = computeWindowGrade(combined, 0, CURRENT_GRADE_WINDOW);
  const profile = buildLookaheadProfile(combined, LOOKAHEAD_METERS);
  const summit = findSummitAlongPath(forward.points, 0);

  let status: ClimbSnapshot['status'] = 'flat';
  if (currentGradePct >= 2.0 || (summit.remainingGain >= 20 && currentGradePct > -0.5)) {
    status = 'climb';
  } else if (currentGradePct <= -1.8) {
    status = 'descent';
  }

  // Prihajajoči odcep znotraj 1,5 km + izris alternativnih vej na zemljevidu.
  let upcomingJunction: UpcomingJunction | null = null;
  const junctionMarkers: JunctionMarker[] = [];
  const branchOverlays: BranchOverlay[] = [];

  for (const j of forward.junctions) {
    if (j.dist > LOOKAHEAD_METERS + 300) break;
    if (j.dist < 2) continue;

    const mainOpt = summarizeBranchOption(
      graph,
      j.nodeId,
      j.prevNodeId,
      j.arrivingBearing,
      j.selectedEdge,
      true
    );
    const altOpts = j.otherEdges.map((alt) =>
      summarizeBranchOption(
        graph,
        j.nodeId,
        j.prevNodeId,
        j.arrivingBearing,
        alt,
        false
      )
    );

    for (let i = 0; i < j.otherEdges.length; i++) {
      const coords = traceBranchCoords(graph, j.nodeId, j.prevNodeId, j.otherEdges[i], 1300);
      if (coords.length >= 2) {
        branchOverlays.push({
          coords,
          isDescent: altOpts[i]?.isDescent ?? false,
          label: altOpts[i]?.label ?? 'Odcep',
        });
      }
    }

    if (j.dist > LOOKAHEAD_METERS) continue;

    const primaryAlt = altOpts[0];
    const hasDescentAlt = altOpts.some((a) => a.isDescent);

    junctionMarkers.push({
      distMeters: j.dist,
      nodeId: j.nodeId,
      label: primaryAlt ? primaryAlt.label : 'Odcep',
      isDescentExit: hasDescentAlt,
    });

    if (!upcomingJunction && primaryAlt) {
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
  }

  // Izdelaj aktivno barvno sled poti za zemljevid (od -120 m do +2600 m).
  const routeOverlay: RouteOverlayPoint[] = combined
    .filter((p) => p.dist >= -120 && p.dist <= 2600)
    .map((p) => ({
      lat: p.lat,
      lon: p.lon,
      gradePct: computeWindowGrade(combined, p.dist, CURRENT_GRADE_WINDOW),
    }));

  const summitPoint: GeoPoint | null =
    summit.remainingDist >= 60 && summit.remainingGain >= 20
      ? interpolateCoordAtDist(forward.points, summit.remainingDist)
      : null;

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
      subtitle: alt ? (alt.isDescent ? `${alt.label} (${formatSlNumber(alt.previewGradePct, 1)} %)` : alt.label) : m.summary,
      isDescentExit: m.isDescent,
      isJunction: true,
    };
  } else {
    nextTurn = detectNextTurnAlongPath(forward.points, 0, LOOKAHEAD_METERS, 42);
    if (!nextTurn && summit.remainingDist > 20 && summit.remainingGain >= 20) {
      nextTurn = {
        type: 'summit',
        distanceMeters: summit.remainingDist,
        title: 'Vrh klanca',
        subtitle: `+${Math.round(summit.remainingGain)} m preostalo`,
      };
    } else if (!nextTurn) {
      nextTurn = {
        type: 'straight',
        distanceMeters: Math.min(LOOKAHEAD_METERS, forward.points[forward.points.length - 1]?.dist ?? 0),
        title: 'Sledi poti',
        subtitle: edge.name || graph.name,
      };
    }
  }

  return {
    mode,
    status,
    lat: match.lat,
    lon: match.lon,
    ele: match.ele,
    headingDeg: match.headingDeg,
    speedKmh: params.speedKmh,
    currentGradePct,
    remainingDistMeters: status === 'descent' && summit.remainingGain < 15 ? 0 : summit.remainingDist,
    remainingGainMeters: status === 'descent' && summit.remainingGain < 15 ? 0 : summit.remainingGain,
    profile,
    junctionMarkers,
    upcomingJunction,
    nextTurn,
    routeOverlay,
    branchOverlays,
    summitPoint,
    activeClimbIndex: 0,
    totalClimbs: 0,
    climbName: edge.name || graph.name,
    progressDistMeters: params.progressDistMeters ?? 0,
    totalRouteDistMeters: params.totalRouteDistMeters ?? 0,
    matchedEdgeId: edge.id,
    lateralDistMeters: match.lateralDistMeters,
    offRoute: match.lateralDistMeters > 80,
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
  speedKmh: number
): ClimbSnapshot {
  const d = clamp(distanceMeters, 0, route.totalDist);
  const pts = route.points;

  // Binarno iskanje trenutne pozicije vzdolž GPX rute.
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

  // Višinski profil za naslednjih 1,5 km.
  const limit = Math.min(LOOKAHEAD_METERS, route.totalDist - d);
  const profile: ProfileSample[] = [];
  for (let offset = 0; offset <= limit; offset += PROFILE_STEP_METERS) {
    profile.push({
      distMeters: offset,
      ele: sampleEleAtRoute(d + offset),
      gradePct: gradeAtRoute(d + offset),
    });
  }
  if (profile.length === 0 || profile[profile.length - 1].distMeters < Math.max(0, limit - 1)) {
    profile.push({
      distMeters: Math.max(0, limit),
      ele: sampleEleAtRoute(d + Math.max(0, limit)),
      gradePct: gradeAtRoute(d + Math.max(0, limit)),
    });
  }

  // Preveri, ali smo na zaznanem klancu.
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
    if (currentGradePct >= 2.0) status = 'climb';
    else if (currentGradePct <= -1.8) status = 'descent';

    if (nextClimb && nextClimb.startDist - d <= 1500) {
      climbName = `Naslednji klanec čez ${formatDistanceShort(nextClimb.startDist - d)}`;
    }
  }

  // Pripravi GPX barvno sled za zemljevid (od -120 m do +2600 m).
  const routeOverlay: RouteOverlayPoint[] = [];
  const ovStart = Math.max(0, d - 120);
  const ovEnd = Math.min(route.totalDist, d + 2600);
  for (let od = ovStart; od <= ovEnd; od += 35) {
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

  // Najprej uporabi eksplicitne navigacijske korake iz A → B usmerjevalnika (če obstajajo).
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

  // Rezervno: samodejna geometrijska detekcija naslednjega zavoja na GPX ruti.
  if (!nextTurn) {
    const gpxForwardPts: PathPoint[] = pts
      .filter((p) => p.dist >= d && p.dist <= d + LOOKAHEAD_METERS + 100)
      .map((p) => ({
        dist: p.dist - d,
        ele: p.ele,
        lat: p.lat,
        lon: p.lon,
      }));
    nextTurn = detectNextTurnAlongPath(
      gpxForwardPts,
      0,
      LOOKAHEAD_METERS,
      36
    );
  }

  let summitPoint: GeoPoint | null = null;
  if (activeClimb) {
    const summitCoord = pts.find((p) => p.dist >= activeClimb.endDist);
    if (summitCoord) summitPoint = { lat: summitCoord.lat, lon: summitCoord.lon };
  }

  if (!nextTurn) {
    if (activeClimb) {
      nextTurn = {
        type: 'summit',
        distanceMeters: remainingDistMeters,
        title: `Vrh (${activeClimb.name})`,
        subtitle: `+${Math.round(remainingGainMeters)} m do vrha`,
      };
    } else if (nextClimb && nextClimb.startDist - d <= LOOKAHEAD_METERS) {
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
        title: 'Sledi GPX poti',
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
    junctionMarkers: [],
    upcomingJunction: null,
    nextTurn,
    routeOverlay,
    branchOverlays: [],
    summitPoint,
    activeClimbIndex,
    totalClimbs: route.climbs.length,
    climbName,
    progressDistMeters: d,
    totalRouteDistMeters: route.totalDist,
    gpxClimbs: route.climbs,
  };
}
