import type {
  DirectedEdge,
  GraphNode,
  RoadGraph,
  RoadTileData,
  SerializedGraph,
} from '../types';
import { bearingDeg, haversineMeters, headingDiffDeg } from './geo';

const DEFAULT_GRID_CELL_DEG = 0.0025; // ~250 m celica

function cellKey(latIdx: number, lonIdx: number): string {
  return `${latIdx}:${lonIdx}`;
}

/**
 * Združi več 5 x 5 km cestnih ploščic v enoten brezšiven RoadGraph
 * (deljena OSM vozlišča na robovih ploščic se samodejno povežejo!).
 */
export function mergeRoadTiles(
  tiles: RoadTileData[],
  centerLat: number,
  centerLon: number
): RoadGraph | null {
  if (tiles.length === 0) return null;

  const nodeMap = new Map<string, GraphNode>();
  const edgePairSeen = new Set<string>();
  const edges: DirectedEdge[] = [];
  let seq = 0;

  for (const tile of tiles) {
    for (const n of tile.nodes) {
      if (!nodeMap.has(n.id)) {
        nodeMap.set(n.id, n);
      }
    }
  }

  for (const tile of tiles) {
    for (const e of tile.edges) {
      const pairKey = `${e.from}->${e.to}`;
      if (edgePairSeen.has(pairKey)) continue;
      if (!nodeMap.has(e.from) || !nodeMap.has(e.to)) continue;
      edgePairSeen.add(pairKey);
      edges.push({
        ...e,
        id: `me_${++seq}`,
      });
    }
  }

  return hydrateGraph({
    id: `merged-${tiles.length}`,
    name: `Offline zemljevid (${tiles.length} ploščic)`,
    createdAt: Date.now(),
    centerLat,
    centerLon,
    radiusKm: Math.round(Math.sqrt(tiles.length) * 2.5),
    nodes: Array.from(nodeMap.values()),
    edges,
  });
}

export function hydrateGraph(data: SerializedGraph): RoadGraph {
  const nodes = new Map<string, GraphNode>();
  const edges = new Map<string, DirectedEdge>();
  const outEdges = new Map<string, DirectedEdge[]>();
  const inEdges = new Map<string, DirectedEdge[]>();
  const spatialGrid = new Map<string, DirectedEdge[]>();
  const gridCellDeg = DEFAULT_GRID_CELL_DEG;

  for (const node of data.nodes) {
    nodes.set(node.id, node);
    outEdges.set(node.id, []);
    inEdges.set(node.id, []);
  }

  for (const edge of data.edges) {
    const fromNode = nodes.get(edge.from);
    const toNode = nodes.get(edge.to);
    if (!fromNode || !toNode) continue;

    edges.set(edge.id, edge);
    outEdges.get(edge.from)?.push(edge);
    inEdges.get(edge.to)?.push(edge);

    const minLat = Math.floor(Math.min(fromNode.lat, toNode.lat) / gridCellDeg);
    const maxLat = Math.floor(Math.max(fromNode.lat, toNode.lat) / gridCellDeg);
    const minLon = Math.floor(Math.min(fromNode.lon, toNode.lon) / gridCellDeg);
    const maxLon = Math.floor(Math.max(fromNode.lon, toNode.lon) / gridCellDeg);

    for (let la = minLat; la <= maxLat; la++) {
      for (let lo = minLon; lo <= maxLon; lo++) {
        const key = cellKey(la, lo);
        let bucket = spatialGrid.get(key);
        if (!bucket) {
          bucket = [];
          spatialGrid.set(key, bucket);
        }
        bucket.push(edge);
      }
    }
  }

  return {
    id: data.id,
    name: data.name,
    createdAt: data.createdAt,
    centerLat: data.centerLat,
    centerLon: data.centerLon,
    radiusKm: data.radiusKm,
    nodes,
    edges,
    outEdges,
    inEdges,
    spatialGrid,
    gridCellDeg,
  };
}

export function serializeGraph(graph: RoadGraph): SerializedGraph {
  return {
    id: graph.id,
    name: graph.name,
    createdAt: graph.createdAt,
    centerLat: graph.centerLat,
    centerLon: graph.centerLon,
    radiusKm: graph.radiusKm,
    nodes: Array.from(graph.nodes.values()),
    edges: Array.from(graph.edges.values()),
  };
}

export function queryNearbyEdges(
  graph: RoadGraph,
  lat: number,
  lon: number,
  ringRadiusCells = 1
): DirectedEdge[] {
  const g = graph.gridCellDeg;
  const cLat = Math.floor(lat / g);
  const cLon = Math.floor(lon / g);
  const seen = new Set<string>();
  const result: DirectedEdge[] = [];

  for (let dLat = -ringRadiusCells; dLat <= ringRadiusCells; dLat++) {
    for (let dLon = -ringRadiusCells; dLon <= ringRadiusCells; dLon++) {
      const bucket = graph.spatialGrid.get(cellKey(cLat + dLat, cLon + dLon));
      if (!bucket) continue;
      for (const edge of bucket) {
        if (!seen.has(edge.id)) {
          seen.add(edge.id);
          result.push(edge);
        }
      }
    }
  }

  return result;
}

export interface RawWayInput {
  id: string;
  nodeIds: string[];
  highway: string;
  name?: string;
  oneway?: 'yes' | '-1' | 'no';
  isTunnelOrBridge?: boolean;
}

/**
 * Poenostavi ravne dele OSM poti (ohrani križišča, končne točke, ostre ovinke
 * in vmesne točke približno na vsakih 60 m za zanesljiv 50 m izračun naklona).
 */
export function simplifyWaysAndBuildGraph(
  meta: {
    id: string;
    name: string;
    centerLat: number;
    centerLon: number;
    radiusKm: number;
  },
  rawNodes: Map<string, { lat: number; lon: number; ele?: number }>,
  ways: RawWayInput[],
  options: { maxSpacingMeters?: number; angleThresholdDeg?: number } = {}
): SerializedGraph {
  const maxSpacing = options.maxSpacingMeters ?? 65;
  const angleThreshold = options.angleThresholdDeg ?? 14;

  // Preštej pojavljanja vozlišč, da prepoznamo križišča.
  const degreeCount = new Map<string, number>();
  for (const way of ways) {
    const unique = way.nodeIds;
    for (let i = 0; i < unique.length; i++) {
      const id = unique[i];
      const inc = i === 0 || i === unique.length - 1 ? 2 : 1;
      degreeCount.set(id, (degreeCount.get(id) ?? 0) + inc);
    }
  }

  const keptNodes = new Map<string, GraphNode>();
  const edges: DirectedEdge[] = [];
  const edgePairSeen = new Set<string>();
  let edgeSeq = 0;

  const ensureNode = (id: string): GraphNode | null => {
    let existing = keptNodes.get(id);
    if (existing) return existing;
    const raw = rawNodes.get(id);
    if (!raw) return null;
    existing = { id, lat: raw.lat, lon: raw.lon, ele: raw.ele ?? 0 };
    keptNodes.set(id, existing);
    return existing;
  };

  const addDirectedEdge = (
    fromNode: GraphNode,
    toNode: GraphNode,
    way: RawWayInput
  ) => {
    const key = `${fromNode.id}->${toNode.id}`;
    if (edgePairSeen.has(key)) return;
    edgePairSeen.add(key);

    const length = haversineMeters(fromNode, toNode);
    if (length < 1) return;

    edges.push({
      id: `e_${++edgeSeq}`,
      from: fromNode.id,
      to: toNode.id,
      length,
      bearing: bearingDeg(fromNode, toNode),
      highway: way.highway,
      name: way.name,
    });
  };

  for (const way of ways) {
    const ids = way.nodeIds.filter((id) => rawNodes.has(id));
    if (ids.length < 2) continue;

    // Ohrani končne točke, križišča, večje spremembe smeri in maksimalen razmik.
    const keptIds: string[] = [ids[0]];
    let lastKept = rawNodes.get(ids[0])!;
    let distSinceKept = 0;

    for (let i = 1; i < ids.length - 1; i++) {
      const id = ids[i];
      const curr = rawNodes.get(id)!;
      const prev = rawNodes.get(ids[i - 1])!;
      const next = rawNodes.get(ids[i + 1])!;

      distSinceKept += haversineMeters(prev, curr);
      const isJunction = (degreeCount.get(id) ?? 0) >= 2;
      const b1 = bearingDeg(lastKept, curr);
      const b2 = bearingDeg(curr, next);
      const isSharpTurn = headingDiffDeg(b1, b2) >= angleThreshold;

      if (isJunction || isSharpTurn || distSinceKept >= maxSpacing) {
        keptIds.push(id);
        lastKept = curr;
        distSinceKept = 0;
      }
    }
    keptIds.push(ids[ids.length - 1]);

    for (let i = 0; i < keptIds.length - 1; i++) {
      const a = ensureNode(keptIds[i]);
      const b = ensureNode(keptIds[i + 1]);
      if (!a || !b || a.id === b.id) continue;

      if (way.oneway === 'yes') {
        addDirectedEdge(a, b, way);
      } else if (way.oneway === '-1') {
        addDirectedEdge(b, a, way);
      } else {
        addDirectedEdge(a, b, way);
        addDirectedEdge(b, a, way);
      }
    }
  }

  return {
    id: meta.id,
    name: meta.name,
    createdAt: Date.now(),
    centerLat: meta.centerLat,
    centerLon: meta.centerLon,
    radiusKm: meta.radiusKm,
    nodes: Array.from(keptNodes.values()),
    edges,
  };
}
