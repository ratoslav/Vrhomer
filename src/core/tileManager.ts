import type {
  GeoPoint,
  RoadGraph,
  RoadTileData,
  TileCacheStats,
} from '../types';
import { enrichNodesWithElevation } from './elevation';
import { mergeRoadTiles } from './graph';
import { fetchRoadTileFromOverpass, latLonToRoadTile } from './overpass';
import {
  clearAllOfflineTiles,
  getOfflineStorageStats,
  listRoadTileKeys,
  loadRoadTile,
  saveRoadTile,
} from './storage';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface TileTask {
  tx: number;
  ty: number;
  key: string;
  priority: number; // nižja = prej
}

/**
 * Samodejni upravitelj 5 x 5 km cestnih ploščic (Auto-Tile Streaming):
 * - Vedno drži v RAM-u 5x5 okno naloženih ploščic okoli kolesarja (~10–15 km v vsako smer).
 * - V smeri vožnje proaktivno prednalaga 2 polni ploščici naprej (7,5–12,5 km pred tabo),
 *   pri dolgih klancih pa celo 3. ploščico (~15–17 km), da je vrh klanca vedno že naložen.
 * - Vse ploščice (ceste + gozdne poti + AWS Terrarium z13 višine) trajno shrani v IndexedDB.
 */
export class RoadTileManager {
  private loadedTiles = new Map<string, RoadTileData>();
  private knownStoredKeys = new Set<string>();
  private failedUntil = new Map<string, number>();

  private activeGraph: RoadGraph | null = null;
  private activeTileKey: string | null = null;
  private lastCenterLat = 45.956;
  private lastCenterLon = 13.648;
  private lastHeadingDeg: number | null = null;

  private autoStreaming = true;
  private queue: TileTask[] = [];
  private workerRunning = false;
  private loadingTileKey: string | null = null;

  private stats: TileCacheStats = {
    roadTileCount: 0,
    terrainTileCount: 0,
    approxMb: 0,
    activeTileKey: null,
    loadingTileKey: null,
    queuedCount: 0,
  };

  private onGraphUpdated: (graph: RoadGraph | null, stats: TileCacheStats) => void;

  constructor(
    onGraphUpdated: (graph: RoadGraph | null, stats: TileCacheStats) => void
  ) {
    this.onGraphUpdated = onGraphUpdated;
  }

  async init(): Promise<void> {
    try {
      const keys = await listRoadTileKeys();
      this.knownStoredKeys = new Set(keys);
      await this.refreshStats();
    } catch {
      // IndexedDB morda ni dostopen
    }
  }

  setAutoStreaming(enabled: boolean): void {
    this.autoStreaming = enabled;
    if (!enabled) {
      this.queue = [];
      this.stats.queuedCount = 0;
      this.onGraphUpdated(this.activeGraph, { ...this.stats });
    }
  }

  getActiveGraph(): RoadGraph | null {
    return this.activeGraph;
  }

  getStats(): TileCacheStats {
    return { ...this.stats };
  }

  async refreshStats(): Promise<void> {
    try {
      const s = await getOfflineStorageStats();
      this.stats = {
        ...this.stats,
        roadTileCount: s.roadTileCount,
        terrainTileCount: s.terrainTileCount,
        approxMb: s.approxMb,
        activeTileKey: this.activeTileKey,
        loadingTileKey: this.loadingTileKey,
        queuedCount: this.queue.length,
      };
      this.onGraphUpdated(this.activeGraph, { ...this.stats });
    } catch {
      // tiho prezri
    }
  }

  /**
   * Posodobi aktivno okno ploščic za trenutno lokacijo in smer vožnje.
   * Če je vklopljeno samodejno nalaganje, v ozadju sproti prenese manjkajoče
   * ploščice do 10–12 km pred tabo (ali do ~17 km pri mega-klancih).
   */
  async updatePosition(
    lat: number,
    lon: number,
    headingDeg: number | null,
    needsExtraAhead = false
  ): Promise<void> {
    this.lastCenterLat = lat;
    this.lastCenterLon = lon;
    if (headingDeg !== null && Number.isFinite(headingDeg)) {
      this.lastHeadingDeg = headingDeg;
    }

    const curr = latLonToRoadTile(lat, lon);
    const tileChanged = curr.key !== this.activeTileKey;
    this.activeTileKey = curr.key;

    // 1) Iz IndexedDB takoj naloži vse že shranjene ploščice v 5x5 okolici (do ~12 km v vsako smer).
    let addedFromDb = false;
    for (let dx = -2; dx <= 2; dx++) {
      for (let dy = -2; dy <= 2; dy++) {
        const key = `${curr.tx + dx}:${curr.ty + dy}`;
        if (!this.loadedTiles.has(key) && this.knownStoredKeys.has(key)) {
          const tile = await loadRoadTile(key).catch(() => null);
          if (tile) {
            this.loadedTiles.set(key, tile);
            addedFromDb = true;
          }
        }
      }
    }

    // Odstrani iz RAM-a ploščice, ki so več kot 3 celice stran (> 15 km), ostanejo pa v IndexedDB.
    let evicted = false;
    for (const [k, t] of this.loadedTiles.entries()) {
      if (Math.abs(t.tx - curr.tx) > 3 || Math.abs(t.ty - curr.ty) > 3) {
        this.loadedTiles.delete(k);
        evicted = true;
      }
    }

    if (addedFromDb || evicted || (tileChanged && this.loadedTiles.size > 0)) {
      this.rebuildMergedGraph();
    }

    // 2) Če je vklopljeno samodejno nalaganje, napolni čakalno vrsto v smeri vožnje.
    if (this.autoStreaming && navigator.onLine) {
      this.enqueueAround(curr.tx, curr.ty, this.lastHeadingDeg, needsExtraAhead);
    }
  }

  private enqueueAround(
    cx: number,
    cy: number,
    headingDeg: number | null,
    needsExtraAhead: boolean
  ): void {
    const now = Date.now();
    const candidates: TileTask[] = [];

    // Vektor smeri vožnje (sever = +y, vzhod = +x)
    const rad = headingDeg !== null ? (headingDeg * Math.PI) / 180 : 0;
    const vx = headingDeg !== null ? Math.sin(rad) : 0;
    const vy = headingDeg !== null ? Math.cos(rad) : 0;

    const consider = (tx: number, ty: number, priority: number) => {
      const key = `${tx}:${ty}`;
      if (this.loadedTiles.has(key) || this.knownStoredKeys.has(key)) return;
      const failExp = this.failedUntil.get(key) ?? 0;
      if (now < failExp) return;
      if (candidates.some((c) => c.key === key)) return;
      candidates.push({ tx, ty, key, priority });
    };

    // Prioriteta 0: trenutna ploščica (takoj!)
    consider(cx, cy, 0);

    // Če se premikamo (poznamo smer vožnje), varčno prednalagaj samo 2 ploščici naprej (10–12 km)
    // in ne vseh 9 ploščic naokoli ob mirovanju — ogromen prihranek 5G baterije!
    if (headingDeg !== null) {
      const f1x = cx + Math.round(vx);
      const f1y = cy + Math.round(vy);
      consider(f1x, f1y, 1);

      const f2x = cx + Math.round(vx * 2);
      const f2y = cy + Math.round(vy * 2);
      consider(f2x, f2y, 2);

      // Če motor zazna mega-klanec, ki se še vzpenja na robu 2. ploščice, dodaj še 3. ploščico (~17 km)!
      if (needsExtraAhead) {
        const f3x = cx + Math.round(vx * 3);
        const f3y = cy + Math.round(vy * 3);
        consider(f3x, f3y, 2.5);
      }
    }

    candidates.sort((a, b) => a.priority - b.priority);
    this.queue = candidates;
    this.stats.queuedCount = this.queue.length;
    this.stats.activeTileKey = this.activeTileKey;

    if (this.queue.length > 0 && !this.workerRunning) {
      void this.runWorker();
    }
  }

  private async runWorker(): Promise<void> {
    if (this.workerRunning) return;
    this.workerRunning = true;

    try {
      while (this.queue.length > 0 && this.autoStreaming) {
        if (!navigator.onLine) break;
        const task = this.queue.shift()!;
        if (this.loadedTiles.has(task.key) || this.knownStoredKeys.has(task.key)) {
          continue;
        }

        this.loadingTileKey = task.key;
        this.stats.loadingTileKey = task.key;
        this.stats.queuedCount = this.queue.length;
        this.onGraphUpdated(this.activeGraph, { ...this.stats });

        try {
          const tile = await this.downloadAndStoreTile(task.tx, task.ty);
          this.loadedTiles.set(tile.key, tile);
          this.knownStoredKeys.add(tile.key);
          this.rebuildMergedGraph();
          await this.refreshStats();
        } catch {
          // Tiho počakaj 90 s pred ponovnim poskusom (npr. slab signal v gozdu).
          this.failedUntil.set(task.key, Date.now() + 90_000);
        }

        this.loadingTileKey = null;
        this.stats.loadingTileKey = null;
        this.stats.queuedCount = this.queue.length;

        if (this.queue.length > 0) {
          await sleep(750);
        }
      }
    } finally {
      this.workerRunning = false;
      this.loadingTileKey = null;
      this.stats.loadingTileKey = null;
      this.stats.queuedCount = this.queue.length;
      this.onGraphUpdated(this.activeGraph, { ...this.stats });
    }
  }

  private async downloadAndStoreTile(
    tx: number,
    ty: number,
    signal?: AbortSignal
  ): Promise<RoadTileData> {
    const { tile, tunnelBridgeChains } = await fetchRoadTileFromOverpass(
      tx,
      ty,
      signal
    );
    await enrichNodesWithElevation(tile.nodes, () => {}, signal);

    // Za predore (tunnel=yes), pokrite prehode in mostove (bridge=yes) linearno interpoliraj višino
    // od zunanjega vozlišča pred vhodom do zunanjega vozlišča za izhodom (prepreči vpliv stene nad portalom!).
    if (tunnelBridgeChains.length > 0) {
      const nodeById = new Map(tile.nodes.map((n) => [n.id, n]));
      const chainNodeSet = new Set<string>();
      for (const chain of tunnelBridgeChains) {
        for (let i = 1; i < chain.length - 1; i++) chainNodeSet.add(chain[i]);
      }

      const adj = new Map<string, string[]>();
      for (const e of tile.edges) {
        let list = adj.get(e.from);
        if (!list) {
          list = [];
          adj.set(e.from, list);
        }
        list.push(e.to);
      }

      const findOutsideAnchorEle = (portalId: string, insideNeighborId: string): number => {
        const portal = nodeById.get(portalId);
        if (!portal) return 0;
        const neighbors = (adj.get(portalId) ?? []).filter(
          (id) => id !== insideNeighborId && !chainNodeSet.has(id)
        );
        if (neighbors.length === 0) return portal.ele;
        // Izberi zunanje vozlišče (nižjo vrednost pri predoru, da se izognemo pobočju nad portalom).
        let sum = 0;
        let count = 0;
        for (const nid of neighbors) {
          const n = nodeById.get(nid);
          if (n) {
            sum += n.ele;
            count++;
          }
        }
        return count > 0 ? Math.min(portal.ele, sum / count) : portal.ele;
      };

      for (const chain of tunnelBridgeChains) {
        const startEle = findOutsideAnchorEle(chain[0], chain[1]);
        const endEle = findOutsideAnchorEle(
          chain[chain.length - 1],
          chain[chain.length - 2]
        );
        const steps = chain.length - 1;
        for (let i = 0; i <= steps; i++) {
          const node = nodeById.get(chain[i]);
          if (node) {
            node.ele = startEle + ((endEle - startEle) * i) / steps;
          }
        }
      }
    }

    await saveRoadTile(tile);
    return tile;
  }

  private rebuildMergedGraph(): void {
    const tiles = Array.from(this.loadedTiles.values());
    this.activeGraph = mergeRoadTiles(tiles, this.lastCenterLat, this.lastCenterLon);
    this.stats.activeTileKey = this.activeTileKey;
    this.stats.loadingTileKey = this.loadingTileKey;
    this.stats.queuedCount = this.queue.length;
    this.onGraphUpdated(this.activeGraph, { ...this.stats });
  }

  /**
   * Ročni predprenos vseh 5x5 km ploščic v radiju 10 km (3x3) ali 20 km (5x5)
   * z VSEMI stranskimi in gozdnimi potmi + AWS Terrarium z13 višinami.
   */
  async prefetchRadius(
    centerLat: number,
    centerLon: number,
    radiusKm: 10 | 20,
    onProgress: (message: string, percent: number) => void,
    signal?: AbortSignal
  ): Promise<number> {
    const center = latLonToRoadTile(centerLat, centerLon);
    const half = radiusKm >= 20 ? 2 : 1; // 1 -> 3x3 (~15x15 km), 2 -> 5x5 (~25x25 km)
    const targets: Array<{ tx: number; ty: number; key: string }> = [];

    for (let dx = -half; dx <= half; dx++) {
      for (let dy = -half; dy <= half; dy++) {
        const tx = center.tx + dx;
        const ty = center.ty + dy;
        targets.push({ tx, ty, key: `${tx}:${ty}` });
      }
    }

    // Začni od sredine navzven.
    targets.sort(
      (a, b) =>
        Math.hypot(a.tx - center.tx, a.ty - center.ty) -
        Math.hypot(b.tx - center.tx, b.ty - center.ty)
    );

    let done = 0;
    let newlyDownloaded = 0;
    const total = targets.length;

    for (const t of targets) {
      if (signal?.aborted) throw new Error('Prenos je bil preklican.');

      if (this.knownStoredKeys.has(t.key)) {
        if (!this.loadedTiles.has(t.key)) {
          const cached = await loadRoadTile(t.key).catch(() => null);
          if (cached) this.loadedTiles.set(t.key, cached);
        }
        done++;
        onProgress(
          `Ploščica ${done}/${total} že shranjena (offline)…`,
          Math.round((done / total) * 100)
        );
        continue;
      }

      onProgress(
        `Prenašam ploščico ${done + 1}/${total} (vse ceste + gozdne poti + višine)…`,
        Math.round((done / total) * 100)
      );

      const tile = await this.downloadAndStoreTile(t.tx, t.ty, signal);
      this.loadedTiles.set(tile.key, tile);
      this.knownStoredKeys.add(tile.key);
      newlyDownloaded++;
      done++;

      onProgress(
        `Shranjeno ${done}/${total} ploščic…`,
        Math.round((done / total) * 100)
      );
      this.rebuildMergedGraph();

      if (done < total) {
        await sleep(650);
      }
    }

    this.lastCenterLat = centerLat;
    this.lastCenterLon = centerLon;
    this.activeTileKey = center.key;
    this.rebuildMergedGraph();
    await this.refreshStats();
    return newlyDownloaded;
  }

  /**
   * Prenese offline koridor vseh 5x5 km ploščic, ki se dotikajo načrtovane 50–200 km poti!
   */
  async prefetchCorridor(
    points: GeoPoint[],
    onProgress: (message: string, percent: number) => void,
    signal?: AbortSignal
  ): Promise<number> {
    const unique = new Map<string, { tx: number; ty: number; key: string }>();
    for (const pt of points) {
      const t = latLonToRoadTile(pt.lat, pt.lon);
      if (!unique.has(t.key)) unique.set(t.key, t);
    }
    const targets = Array.from(unique.values());
    const total = targets.length;
    if (total === 0) return 0;

    let done = 0;
    let newlyDownloaded = 0;

    for (const t of targets) {
      if (signal?.aborted) throw new Error('Prenos je bil preklican.');
      if (this.knownStoredKeys.has(t.key)) {
        if (!this.loadedTiles.has(t.key)) {
          const cached = await loadRoadTile(t.key).catch(() => null);
          if (cached) this.loadedTiles.set(t.key, cached);
        }
        done++;
        onProgress(
          `Koridor: ploščica ${done}/${total} že offline…`,
          Math.round((done / total) * 100)
        );
        continue;
      }

      onProgress(
        `Koridor: prenašam ploščico ${done + 1}/${total} (vse poti + višine)…`,
        Math.round((done / total) * 100)
      );
      const tile = await this.downloadAndStoreTile(t.tx, t.ty, signal);
      this.loadedTiles.set(tile.key, tile);
      this.knownStoredKeys.add(tile.key);
      newlyDownloaded++;
      done++;

      onProgress(
        `Koridor: shranjeno ${done}/${total} ploščic…`,
        Math.round((done / total) * 100)
      );
      if (done < total) await sleep(650);
    }

    this.rebuildMergedGraph();
    await this.refreshStats();
    return newlyDownloaded;
  }

  async clearCache(): Promise<void> {
    this.queue = [];
    this.loadedTiles.clear();
    this.knownStoredKeys.clear();
    this.failedUntil.clear();
    this.activeGraph = null;
    await clearAllOfflineTiles();
    await this.refreshStats();
  }
}
