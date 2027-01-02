import type { GeoPoint } from '../types';
import { haversineMeters, projectPointToSegment } from './geo';
import {
  clearRideHeatmap,
  loadRideHeatmapCells,
  saveRideHeatmapBatch,
  type RideHeatmapCellRecord,
} from './storage';

const CELL_DEG = 0.0007; // ~78 m (lat) x ~55 m (lon pri 46° N)
const MAX_CELL_WEIGHT = 300;
const SESSION_COOLDOWN_MS = 180_000; // 3 min na isto celico med eno vožnjo (da semafor ne napihne teže)

function cellKeyFromLatLon(lat: number, lon: number): string {
  const la = Math.floor(lat / CELL_DEG);
  const lo = Math.floor(lon / CELL_DEG);
  return `${la}:${lo}`;
}

function latLonFromCellKey(key: string): GeoPoint {
  const [laStr, loStr] = key.split(':');
  const la = Number(laStr);
  const lo = Number(loStr);
  return {
    lat: (la + 0.5) * CELL_DEG,
    lon: (lo + 0.5) * CELL_DEG,
  };
}

/**
 * 100 % lokalni, zasebni učni spomin kolesarjevih najljubših poti (Osebni Heatmap v IndexedDB):
 * - Med vožnjo z GPS-om pasivno beleži celice (~75 m), po katerih dejansko kolesariš.
 * - Uči se tudi ob ročni izbiri alternativne poti ali uvozu lastne GPX sledi (npr. iz Strave).
 * - V Prosti vožnji pomaga napovedati tvoje običajne odcepe na križiščih.
 * - V Cilj / Pot prednostno predlaga in vodi čez tvoje najpogostejše odseke (prek BRouter via-točke).
 */
export class RideHistoryManager {
  private cells = new Map<string, number>();
  private dirtyKeys = new Set<string>();
  private sessionLastBump = new Map<string, number>();
  private lastLivePt: GeoPoint | null = null;
  private flushTimer: number | null = null;
  private enabled = true;

  async init(): Promise<void> {
    try {
      const records = await loadRideHeatmapCells();
      for (const r of records) {
        if (r.count > 0) this.cells.set(r.key, r.count);
      }
    } catch {
      // tiho nadaljuj brez zgodovine
    }
  }

  setEnabled(val: boolean): void {
    this.enabled = val;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  /**
   * Pasivno beleženje med dejansko GPS vožnjo (brez vpliva na baterijo).
   */
  recordLivePoint(lat: number, lon: number, speedKmh: number): void {
    if (!this.enabled) return;
    if (speedKmh < 3.5) return; // ne beleži mirovanja

    if (this.lastLivePt && haversineMeters(this.lastLivePt, { lat, lon }) < 35) {
      return;
    }
    this.lastLivePt = { lat, lon };

    const key = cellKeyFromLatLon(lat, lon);
    const now = Date.now();
    const last = this.sessionLastBump.get(key) ?? 0;
    if (now - last < SESSION_COOLDOWN_MS) return;

    this.sessionLastBump.set(key, now);
    this.bumpCell(key, 3);
    this.scheduleFlush();
  }

  /**
   * Učenje iz izbrane poti (weight=1) ali uvožene osebne GPX sledi (weight=4).
   */
  async recordRoutePoints(points: GeoPoint[], weight = 1): Promise<number> {
    if (!this.enabled || points.length < 2) return 0;
    const touched = new Set<string>();
    let last: GeoPoint | null = null;

    for (const pt of points) {
      if (last && haversineMeters(last, pt) < 35) continue;
      last = pt;
      const key = cellKeyFromLatLon(pt.lat, pt.lon);
      if (touched.has(key)) continue;
      touched.add(key);
      this.bumpCell(key, weight);
    }

    await this.flushNow();
    return touched.size;
  }

  private bumpCell(key: string, delta: number): void {
    const prev = this.cells.get(key) ?? 0;
    const next = Math.min(MAX_CELL_WEIGHT, prev + delta);
    if (next !== prev) {
      this.cells.set(key, next);
      this.dirtyKeys.add(key);
    }
  }

  private scheduleFlush(): void {
    if (this.flushTimer !== null) return;
    this.flushTimer = window.setTimeout(() => {
      this.flushTimer = null;
      void this.flushNow();
    }, 12_000);
  }

  async flushNow(): Promise<void> {
    if (this.flushTimer !== null) {
      window.clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.dirtyKeys.size === 0) return;

    const now = Date.now();
    const batch: RideHeatmapCellRecord[] = [];
    for (const key of this.dirtyKeys) {
      const count = this.cells.get(key) ?? 0;
      if (count > 0) batch.push({ key, count, lastSeen: now });
    }
    this.dirtyKeys.clear();

    if (batch.length > 0) {
      try {
        await saveRideHeatmapBatch(batch);
      } catch {
        // tiho prezri
      }
    }
  }

  /**
   * Hiter O(1) vpogled teže celice (z blagim prelivom iz sosednjih celic zaradi GPS odstopanja).
   */
  getCellWeight(lat: number, lon: number): number {
    if (!this.enabled || this.cells.size === 0) return 0;
    const la = Math.floor(lat / CELL_DEG);
    const lo = Math.floor(lon / CELL_DEG);
    let best = this.cells.get(`${la}:${lo}`) ?? 0;
    const n1 = this.cells.get(`${la + 1}:${lo}`) ?? 0;
    const n2 = this.cells.get(`${la - 1}:${lo}`) ?? 0;
    const n3 = this.cells.get(`${la}:${lo + 1}`) ?? 0;
    const n4 = this.cells.get(`${la}:${lo - 1}`) ?? 0;
    const neighborMax = Math.max(n1, n2, n3, n4) * 0.45;
    if (neighborMax > best) best = neighborMax;
    return best;
  }

  /**
   * Normalizirana naklonjenost (0..1) za prednost pri izbiri odcepa v Prosti vožnji.
   */
  getPointAffinity(lat: number, lon: number): number {
    const w = this.getCellWeight(lat, lon);
    if (w <= 0) return 0;
    return Math.min(1, Math.log2(1 + w) / 4.5);
  }

  /**
   * Izračuna odstotek ujemanja predlagane poti s tvojimi naučenimi potmi (0..100 %).
   */
  scoreRouteAffinity(points: GeoPoint[]): { affinityPct: number; avgWeight: number } {
    if (!this.enabled || this.cells.size === 0 || points.length < 2) {
      return { affinityPct: 0, avgWeight: 0 };
    }
    const stride = Math.max(1, Math.floor(points.length / 80));
    let matched = 0;
    let total = 0;
    let weightSum = 0;

    for (let i = 0; i < points.length; i += stride) {
      const w = this.getCellWeight(points[i].lat, points[i].lon);
      total++;
      weightSum += w;
      if (w >= 0.9) matched++;
    }

    return {
      affinityPct: total > 0 ? Math.round((matched / total) * 100) : 0,
      avgWeight: total > 0 ? weightSum / total : 0,
    };
  }

  /**
   * Poišče najmočnejšo naučeno vmesno točko (via-point) v koridorju med startom in ciljem,
   * da BRouter zna predlagati točno tvojo običajno kolesarsko pot!
   */
  findLearnedCorridorViaPoint(
    start: GeoPoint,
    end: GeoPoint
  ): (GeoPoint & { score: number }) | null {
    if (!this.enabled || this.cells.size < 4) return null;
    const directDist = haversineMeters(start, end);
    if (directDist < 1200) return null;

    const maxLateral = Math.max(2200, Math.min(6000, directDist * 0.35));
    const minEndDist = Math.min(600, directDist * 0.18);

    let bestPt: (GeoPoint & { score: number }) | null = null;

    for (const [key, count] of this.cells) {
      if (count < 3) continue;
      const pt = latLonFromCellKey(key);
      const proj = projectPointToSegment(pt, start, end);
      if (proj.t < 0.2 || proj.t > 0.8) continue;
      if (proj.distMeters > maxLateral) continue;
      if (
        haversineMeters(pt, start) < minEndDist ||
        haversineMeters(pt, end) < minEndDist
      ) {
        continue;
      }

      // Prednost močno zvoženim celicam blizu sredine koridorja (t ~ 0.5)
      const centerBonus = 1 - Math.abs(proj.t - 0.5) * 0.8;
      // Upoštevaj še lokalno gostoto (če so tudi sosednje celice zvožene -> prava pot, ne osamljena točka!)
      const localSupport = this.getCellWeight(pt.lat, pt.lon);
      const score = (count + localSupport * 0.5) * centerBonus;
      if (!bestPt || score > bestPt.score) {
        bestPt = { lat: pt.lat, lon: pt.lon, score };
      }
    }

    return bestPt && bestPt.score >= 4 ? bestPt : null;
  }

  getStats(): { cellCount: number; approxKm: number } {
    const cellCount = this.cells.size;
    return {
      cellCount,
      approxKm: cellCount * 0.075,
    };
  }

  async clear(): Promise<void> {
    this.cells.clear();
    this.dirtyKeys.clear();
    this.sessionLastBump.clear();
    this.lastLivePt = null;
    await clearRideHeatmap();
  }
}
