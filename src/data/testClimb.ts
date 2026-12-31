import type {
  DirectedEdge,
  GraphNode,
  RoadGraph,
  SerializedGraph,
} from '../types';
import { bearingDeg, haversineMeters, movePoint } from '../core/geo';
import { hydrateGraph } from '../core/graph';

export interface TestRouteInfo {
  graph: RoadGraph;
  startNodeId: string;
  startEdgeId: string;
  mainPathNodeIds: string[];
  junctionNodeIds: string[];
  approxTotalDistMeters: number;
  climbStartDistMeters: number;
  summitDistMeters: number;
}

/**
 * Vgrajen razvejan testni klanec (Način A) v Sloveniji (anchor pri Polhovem Gradcu / Katarini):
 * - ~4,0 km vzpona (310 m -> 624 m, +314 vm) s pestrim profilom vseh 4 barvnih con
 *   (< 4 %, 4–7 %, 7–10 % in > 10 %).
 * - Dva stranska odcepa:
 *   1) Pri ~1,30 km: desni izhod v spust (-3,4 %) proti dolini
 *   2) Pri ~2,65 km: levi izhod v spust (-4,9 %) proti sosednjemu grebenu
 * - Po vrhu sledi še 1,6 km razgibanega spusta za popoln 1,5 km predogled čez vrh.
 */
export function createTestClimb(): TestRouteInfo {
  const nodes: GraphNode[] = [];
  const edges: DirectedEdge[] = [];
  let edgeSeq = 0;

  const addNode = (id: string, lat: number, lon: number, ele: number): GraphNode => {
    const n: GraphNode = { id, lat, lon, ele };
    nodes.push(n);
    return n;
  };

  const addTwoWay = (
    a: GraphNode,
    b: GraphNode,
    opts: {
      name: string;
      highway: string;
      isMain?: boolean;
      forwardBranchLabel?: string;
    }
  ): DirectedEdge => {
    const length = haversineMeters(a, b);
    const fwd: DirectedEdge = {
      id: `te_${++edgeSeq}`,
      from: a.id,
      to: b.id,
      length,
      bearing: bearingDeg(a, b),
      highway: opts.highway,
      name: opts.name,
      isMainTestBranch: opts.isMain ?? false,
      branchLabel: opts.forwardBranchLabel,
    };
    const rev: DirectedEdge = {
      id: `te_${++edgeSeq}`,
      from: b.id,
      to: a.id,
      length,
      bearing: bearingDeg(b, a),
      highway: opts.highway,
      name: opts.name,
      isMainTestBranch: false,
    };
    edges.push(fwd, rev);
    return fwd;
  };

  // Odseki glavne poti: [dolžina v m, naklon %, sprememba azimuta °]
  const mainSegments: Array<{
    len: number;
    grade: number;
    dBearing: number;
    name: string;
    markJunction?: string;
  }> = [
    // Kratko uvodno ogrevanje
    { len: 100, grade: 2.0, dBearing: 0, name: 'Testni vzpon — Vznožje' },
    { len: 100, grade: 2.5, dBearing: 2, name: 'Testni vzpon — Vznožje' },
    // Odsek 1: zmeren uvod (zelena -> rumena)
    { len: 200, grade: 3.6, dBearing: 3, name: 'Testni vzpon — Spodnji del' },
    { len: 200, grade: 5.2, dBearing: -2, name: 'Testni vzpon — Spodnji del' },
    { len: 200, grade: 6.4, dBearing: -4, name: 'Testni vzpon — Spodnji del' },
    { len: 250, grade: 7.8, dBearing: 5, name: 'Testni vzpon — Gozdna cesta' },
    // Odcep 1 pri 1300 m
    {
      len: 250,
      grade: 8.2,
      dBearing: 3,
      name: 'Testni vzpon — Pred prvim odcepom',
      markJunction: 'j1',
    },
    // Odsek 2: strmejši srednji del (rumena -> oranžna -> rdeča)
    { len: 200, grade: 6.1, dBearing: -5, name: 'Testni vzpon — Nad odcepom' },
    { len: 250, grade: 9.2, dBearing: -3, name: 'Testni vzpon — Kaskada' },
    { len: 250, grade: 11.4, dBearing: 6, name: 'Testni vzpon — Strmina' },
    { len: 250, grade: 10.6, dBearing: 4, name: 'Testni vzpon — Strmina' },
    { len: 200, grade: 5.8, dBearing: -6, name: 'Testni vzpon — Pred drugim odcepom' },
    // Odcep 2 pri 2650 m
    {
      len: 200,
      grade: 7.5,
      dBearing: -2,
      name: 'Testni vzpon — Grebenski odcep',
      markJunction: 'j2',
    },
    // Odsek 3: zaključni strm zid do vrha (oranžna -> rdeča -> vrh)
    { len: 250, grade: 8.8, dBearing: 5, name: 'Testni vzpon — Zaključek' },
    { len: 300, grade: 11.8, dBearing: 2, name: 'Testni vzpon — Zadnja strmina' },
    { len: 300, grade: 9.4, dBearing: -4, name: 'Testni vzpon — Pred vrhom' },
    { len: 250, grade: 6.5, dBearing: -3, name: 'Testni vzpon — Izravnava' },
    { len: 250, grade: 3.4, dBearing: 2, name: 'Testni vzpon — Vrh' },
    // Po vrhu (spust + predogled čez vrh)
    { len: 250, grade: -2.2, dBearing: 8, name: 'Testni vrh — Spust' },
    { len: 300, grade: -5.4, dBearing: 5, name: 'Testni vrh — Spust' },
    { len: 350, grade: -6.8, dBearing: -4, name: 'Testni vrh — Spust' },
    { len: 350, grade: -4.2, dBearing: -3, name: 'Testni vrh — Spust' },
    { len: 350, grade: -2.0, dBearing: 2, name: 'Testni vrh — Spust' },
  ];

  // Razbij daljše segmente na 50 m korake za gladko geometrijo in natančno 50 m okno naklona.
  const startCoord = { lat: 46.0685, lon: 14.3125 };
  let currPos = { ...startCoord };
  let currEle = 310;
  let currBearing = 42;
  let totalDist = 0;

  let nodeSeq = 0;
  const startNode = addNode(`tn_${nodeSeq++}`, currPos.lat, currPos.lon, currEle);
  let prevNode = startNode;

  const mainPathNodeIds: string[] = [startNode.id];
  const junctionNodeIds: string[] = [];
  const junctionInfo = new Map<string, { node: GraphNode; bearing: number }>();

  let startEdgeId = '';
  const climbStartDistMeters = 200;
  let summitDistMeters = 0;
  let maxEleSeen = currEle;

  for (const seg of mainSegments) {
    const steps = Math.max(1, Math.round(seg.len / 50));
    const stepLen = seg.len / steps;

    for (let s = 0; s < steps; s++) {
      currBearing = (currBearing + seg.dBearing / steps + 360) % 360;
      currPos = movePoint(currPos, currBearing, stepLen);
      currEle += (stepLen * seg.grade) / 100;
      totalDist += stepLen;

      if (currEle > maxEleSeen) {
        maxEleSeen = currEle;
        summitDistMeters = totalDist;
      }

      const nextNode = addNode(
        `tn_${nodeSeq++}`,
        currPos.lat,
        currPos.lon,
        currEle
      );
      const edge = addTwoWay(prevNode, nextNode, {
        name: seg.name,
        highway: 'tertiary',
        isMain: true,
        forwardBranchLabel: 'Naravnost na vrh',
      });
      if (!startEdgeId) startEdgeId = edge.id;

      mainPathNodeIds.push(nextNode.id);
      prevNode = nextNode;
    }

    if (seg.markJunction) {
      junctionNodeIds.push(prevNode.id);
      junctionInfo.set(seg.markJunction, {
        node: prevNode,
        bearing: currBearing,
      });
    }
  }

  // Dodaj stransko vejo 1 (DESNO v spust pri ~1,30 km)
  const j1 = junctionInfo.get('j1');
  if (j1) {
    let bPos = { lat: j1.node.lat, lon: j1.node.lon };
    let bEle = j1.node.ele;
    let bBearing = (j1.bearing + 52) % 360; // ostro desno
    let bPrev = j1.node;

    const branch1Steps = [
      { len: 50, grade: -2.8, dB: 6 },
      { len: 50, grade: -3.4, dB: 4 },
      { len: 50, grade: -3.8, dB: 2 },
      { len: 50, grade: -3.5, dB: -2 },
      { len: 100, grade: -4.2, dB: -3 },
      { len: 150, grade: -5.0, dB: 2 },
      { len: 200, grade: -5.5, dB: 4 },
      { len: 250, grade: -4.6, dB: -3 },
      { len: 300, grade: -3.2, dB: 0 },
    ];

    for (let i = 0; i < branch1Steps.length; i++) {
      const st = branch1Steps[i];
      bBearing = (bBearing + st.dB + 360) % 360;
      bPos = movePoint(bPos, bBearing, st.len);
      bEle += (st.len * st.grade) / 100;
      const bn = addNode(`b1_${i}`, bPos.lat, bPos.lon, bEle);
      addTwoWay(bPrev, bn, {
        name: 'Stranski spust — Dolina',
        highway: 'unclassified',
        isMain: false,
        forwardBranchLabel: i === 0 ? 'Desno v spust' : undefined,
      });
      bPrev = bn;
    }
  }

  // Dodaj stransko vejo 2 (LEVO v strmejši spust pri ~2,65 km)
  const j2 = junctionInfo.get('j2');
  if (j2) {
    let bPos = { lat: j2.node.lat, lon: j2.node.lon };
    let bEle = j2.node.ele;
    let bBearing = (j2.bearing - 56 + 360) % 360; // ostro levo
    let bPrev = j2.node;

    const branch2Steps = [
      { len: 50, grade: -4.2, dB: -6 },
      { len: 50, grade: -5.1, dB: -4 },
      { len: 50, grade: -5.6, dB: 0 },
      { len: 50, grade: -4.8, dB: 3 },
      { len: 100, grade: -5.8, dB: 5 },
      { len: 150, grade: -6.4, dB: 2 },
      { len: 250, grade: -5.9, dB: -4 },
      { len: 300, grade: -4.3, dB: -2 },
      { len: 350, grade: -2.9, dB: 1 },
    ];

    for (let i = 0; i < branch2Steps.length; i++) {
      const st = branch2Steps[i];
      bBearing = (bBearing + st.dB + 360) % 360;
      bPos = movePoint(bPos, bBearing, st.len);
      bEle += (st.len * st.grade) / 100;
      const bn = addNode(`b2_${i}`, bPos.lat, bPos.lon, bEle);
      addTwoWay(bPrev, bn, {
        name: 'Stranski spust — Greben',
        highway: 'unclassified',
        isMain: false,
        forwardBranchLabel: i === 0 ? 'Levo v spust' : undefined,
      });
      bPrev = bn;
    }
  }

  const serialized: SerializedGraph = {
    id: 'builtin-test-climb',
    name: 'Testni razvejan klanec',
    createdAt: Date.now(),
    centerLat: startCoord.lat,
    centerLon: startCoord.lon,
    radiusKm: 5,
    nodes,
    edges,
  };

  return {
    graph: hydrateGraph(serialized),
    startNodeId: startNode.id,
    startEdgeId,
    mainPathNodeIds,
    junctionNodeIds,
    approxTotalDistMeters: totalDist,
    climbStartDistMeters,
    summitDistMeters,
  };
}
