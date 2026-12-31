import type {
  DataMode,
  DirectedEdge,
  GpxRoute,
  RoadGraph,
} from '../types';
import { clamp, headingDiffDeg, lerp } from './geo';

export type SimSpeedMultiplier = 1 | 2 | 5 | 10;

interface SimGraphNodeStep {
  nodeId: string;
  edgeIdFromPrev: string | null;
  cumDist: number;
  ele: number;
}

export class RideSimulator {
  private mode: DataMode = 'test';
  private playing = false;
  private multiplier: SimSpeedMultiplier = 5;
  private progressMeters = 0;
  private currentSpeedKmh = 18;
  private simHrBpm = 142;

  private graph: RoadGraph | null = null;
  private graphStartNodeId: string | null = null;
  private gpxRoute: GpxRoute | null = null;

  /** Uporabnikova izbira izhodnega odseka na določenem vozlišču (nodeId -> edgeId). */
  readonly preferredTurns = new Map<string, string>();
  /** Izračunana aktivna pot po grafu (se osveži ob spremembi izbire odcepa). */
  private graphPath: SimGraphNodeStep[] = [];
  private totalGraphDist = 0;

  setModeTest(graph: RoadGraph, startNodeId: string): void {
    this.mode = 'test';
    this.graph = graph;
    this.graphStartNodeId = startNodeId;
    this.preferredTurns.clear();
    this.progressMeters = 0;
    this.playing = false;
    this.rebuildGraphPath();
  }

  setModeLocal(graph: RoadGraph): void {
    this.mode = 'local';
    this.graph = graph;
    this.preferredTurns.clear();
    this.graphStartNodeId = this.pickBestStartNode(graph);
    this.progressMeters = 0;
    this.playing = false;
    this.rebuildGraphPath();
  }

  setModeGpx(route: GpxRoute): void {
    this.mode = 'gpx';
    this.gpxRoute = route;
    this.progressMeters = 0;
    this.playing = false;
  }

  private pickBestStartNode(graph: RoadGraph): string | null {
    // Poišči začetno vozlišče z najbolj zanimivim bližnjim vzponom (ali najvišjim povezanostnim stopnjo).
    let bestId: string | null = null;
    let bestScore = -1;

    const nodes = Array.from(graph.nodes.values());
    const stride = Math.max(1, Math.floor(nodes.length / 80));

    for (let i = 0; i < nodes.length; i += stride) {
      const n = nodes[i];
      const outs = graph.outEdges.get(n.id) ?? [];
      if (outs.length === 0) continue;

      let bestGain = 0;
      for (const e of outs) {
        const next = graph.nodes.get(e.to);
        if (!next) continue;
        const dEle = next.ele - n.ele;
        if (dEle > bestGain) bestGain = dEle;
      }

      const score = bestGain * 3 + outs.length * 0.5;
      if (score > bestScore) {
        bestScore = score;
        bestId = n.id;
      }
    }

    return bestId ?? nodes[0]?.id ?? null;
  }

  /** Nastavi uporabnikovo izbiro na prihajajočem križišču in ohrani trenutno pozicijo. */
  selectBranchTurn(nodeId: string, edgeId: string): void {
    this.preferredTurns.set(nodeId, edgeId);
    if (this.mode === 'test' || this.mode === 'local') {
      const prevDist = this.progressMeters;
      this.rebuildGraphPath();
      this.progressMeters = clamp(prevDist, 0, this.totalGraphDist);
    }
  }

  private rebuildGraphPath(): void {
    const graph = this.graph;
    if (!graph || !this.graphStartNodeId) {
      this.graphPath = [];
      this.totalGraphDist = 0;
      return;
    }

    const startNode = graph.nodes.get(this.graphStartNodeId);
    if (!startNode) return;

    const steps: SimGraphNodeStep[] = [
      {
        nodeId: startNode.id,
        edgeIdFromPrev: null,
        cumDist: 0,
        ele: startNode.ele,
      },
    ];

    let currNodeId = startNode.id;
    let prevNodeId = '';
    let arrivingBearing: number | null = null;
    let cumDist = 0;
    const visitedEdges = new Set<string>();

    let guard = 0;
    while (cumDist < 18000 && guard++ < 800) {
      const outs = (graph.outEdges.get(currNodeId) ?? []).filter((e) => {
        if (visitedEdges.has(e.id)) return false;
        if (e.to === prevNodeId) return false;
        if (arrivingBearing !== null && headingDiffDeg(arrivingBearing, e.bearing) >= 135) {
          return false;
        }
        return true;
      });
      if (outs.length === 0) break;

      let chosen: DirectedEdge | undefined;
      const prefId = this.preferredTurns.get(currNodeId);
      if (prefId) {
        chosen = outs.find((e) => e.id === prefId);
      }

      if (!chosen) {
        // V Načinu A daj prednost glavni veji, v Načinu C najbolj ravni cesti.
        let best = outs[0];
        let bestScore = Number.POSITIVE_INFINITY;
        for (const e of outs) {
          let score =
            arrivingBearing !== null ? headingDiffDeg(arrivingBearing, e.bearing) : 0;
          if (e.isMainTestBranch) score -= 40;
          if (score < bestScore) {
            bestScore = score;
            best = e;
          }
        }
        chosen = best;
      }

      const nextNode = graph.nodes.get(chosen.to);
      if (!nextNode) break;

      cumDist += chosen.length;
      visitedEdges.add(chosen.id);
      prevNodeId = currNodeId;
      currNodeId = nextNode.id;
      arrivingBearing = chosen.bearing;

      steps.push({
        nodeId: nextNode.id,
        edgeIdFromPrev: chosen.id,
        cumDist,
        ele: nextNode.ele,
      });
    }

    this.graphPath = steps;
    this.totalGraphDist = cumDist;
  }

  isPlaying(): boolean {
    return this.playing;
  }

  setPlaying(val: boolean): void {
    this.playing = val;
  }

  togglePlay(): boolean {
    this.playing = !this.playing;
    return this.playing;
  }

  getMultiplier(): SimSpeedMultiplier {
    return this.multiplier;
  }

  setMultiplier(mult: SimSpeedMultiplier): void {
    this.multiplier = mult;
  }

  getTotalDistance(): number {
    if (this.mode === 'gpx') return this.gpxRoute?.totalDist ?? 0;
    return this.totalGraphDist;
  }

  getProgressDistance(): number {
    return this.progressMeters;
  }

  setProgressDistance(meters: number): void {
    this.progressMeters = clamp(meters, 0, this.getTotalDistance());
  }

  setProgressRatio(ratio: number): void {
    this.setProgressDistance(clamp(ratio, 0, 1) * this.getTotalDistance());
  }

  getSpeedKmh(): number {
    return this.currentSpeedKmh;
  }

  getSimulatedHrBpm(): number {
    return Math.round(this.simHrBpm);
  }

  /** Skoči neposredno na začetek naslednjega klanca (v GPX ali grafu). */
  jumpToNextClimb(): string | null {
    if (this.mode === 'gpx' && this.gpxRoute) {
      const climbs = this.gpxRoute.climbs;
      if (climbs.length === 0) return null;
      const next =
        climbs.find((c) => c.startDist > this.progressMeters + 60) ?? climbs[0];
      this.progressMeters = next.startDist;
      return `${next.name} (${Math.round(next.gainMeters)} m)`;
    }

    if (this.graphPath.length > 2) {
      // Poišči začetek naslednjega odseka z naklonom >= 3,5 %.
      const currD = this.progressMeters;
      let startIdx = 0;
      while (
        startIdx < this.graphPath.length - 1 &&
        this.graphPath[startIdx].cumDist <= currD + 120
      ) {
        startIdx++;
      }

      for (let i = startIdx; i < this.graphPath.length - 2; i++) {
        const a = this.graphPath[i];
        const b = this.graphPath[i + 2];
        const span = b.cumDist - a.cumDist;
        const grade = span > 10 ? ((b.ele - a.ele) / span) * 100 : 0;
        if (grade >= 3.5) {
          this.progressMeters = a.cumDist;
          return 'Začetek klanca';
        }
      }

      // Če smo že čez vse klance, skoči nazaj na začetek klanca.
      this.progressMeters = this.mode === 'test' ? 200 : 0;
      return 'Začetek rute';
    }

    return null;
  }

  /** Skoči na začetek konkretnega GPX klanca po indeksu (1-based). */
  jumpToGpxClimb(index: number): boolean {
    if (this.mode !== 'gpx' || !this.gpxRoute) return false;
    const climb = this.gpxRoute.climbs.find((c) => c.index === index);
    if (!climb) return false;
    this.progressMeters = climb.startDist;
    return true;
  }

  /** Realistična hitrost glede na naklon (%) za simulacijo kolesarja. */
  private computeTargetSpeedKmh(gradePct: number): number {
    if (gradePct >= 12) return 9.5;
    if (gradePct >= 9) return 11.8;
    if (gradePct >= 6) return 15.2;
    if (gradePct >= 3) return 20.5;
    if (gradePct >= 0) return 27.5;
    if (gradePct >= -3) return 35.0;
    if (gradePct >= -6) return 44.0;
    return 52.0;
  }

  /** Posodobi simulacijo za dtSeconds in vrne novo stanje hitrosti ter HR. */
  step(dtSeconds: number, lastKnownGradePct: number): void {
    const targetSpeed = this.computeTargetSpeedKmh(lastKnownGradePct);
    this.currentSpeedKmh = lerp(this.currentSpeedKmh, targetSpeed, clamp(dtSeconds * 2.5, 0, 1));

    // Realističen odziv srčnega utripa na naklon (z rahlo vztrajnostjo in pulzom).
    const effortHr = clamp(
      118 + lastKnownGradePct * 5.6 + (this.currentSpeedKmh > 32 ? -10 : 0),
      102,
      188
    );
    this.simHrBpm = lerp(this.simHrBpm, effortHr, clamp(dtSeconds * 0.45, 0, 1));

    if (!this.playing) return;

    const total = this.getTotalDistance();
    if (total <= 0) return;

    const metersPerSec = (this.currentSpeedKmh / 3.6) * this.multiplier;
    this.progressMeters += metersPerSec * dtSeconds;

    if (this.progressMeters >= total) {
      this.progressMeters = total;
      this.playing = false;
    }
  }

  /** Vrne trenutno simulirano GPS pozicijo na aktivnem grafu. */
  getGraphPose(): {
    lat: number;
    lon: number;
    headingDeg: number;
    edgeId: string;
  } | null {
    const graph = this.graph;
    if (!graph || this.graphPath.length < 2) return null;

    const d = clamp(this.progressMeters, 0, this.totalGraphDist);
    let lo = 0;
    let hi = this.graphPath.length - 1;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (this.graphPath[mid].cumDist <= d) lo = mid;
      else hi = mid;
    }

    const s0 = this.graphPath[lo];
    const s1 = this.graphPath[Math.min(lo + 1, this.graphPath.length - 1)];
    const n0 = graph.nodes.get(s0.nodeId);
    const n1 = graph.nodes.get(s1.nodeId);
    if (!n0 || !n1) return null;

    const span = Math.max(1e-6, s1.cumDist - s0.cumDist);
    const t = clamp((d - s0.cumDist) / span, 0, 1);

    const edgeId = s1.edgeIdFromPrev ?? '';
    const edge = graph.edges.get(edgeId);

    return {
      lat: lerp(n0.lat, n1.lat, t),
      lon: lerp(n0.lon, n1.lon, t),
      headingDeg: edge?.bearing ?? 0,
      edgeId,
    };
  }
}
