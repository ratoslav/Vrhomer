import type { RoadTileData } from '../types';

const DB_NAME = 'vrhomer-offline-db';
const DB_VERSION = 5; // v5: dodan ride_heatmap za lokalno učenje priljubljenih poti
const ROAD_TILES_STORE = 'road_tiles';
const TERRAIN_TILES_STORE = 'terrain_tiles';
const RIDE_HEATMAP_STORE = 'ride_heatmap';

export interface RideHeatmapCellRecord {
  key: string; // "latCell:lonCell"
  count: number;
  lastSeen: number;
}

interface TerrainTileRecord {
  key: string; // "z/x/y"
  blob: Blob;
  createdAt: number;
}

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onerror = () => {
      dbPromise = null;
      reject(req.error ?? new Error('IndexedDB ni na voljo.'));
    };
    req.onsuccess = () => resolve(req.result);
    req.onupgradeneeded = (ev) => {
      const db = req.result;
      const oldVersion = ev.oldVersion;
      if (!db.objectStoreNames.contains(ROAD_TILES_STORE)) {
        db.createObjectStore(ROAD_TILES_STORE, { keyPath: 'key' });
      } else if (oldVersion < 4) {
        // Ob prehodu na v2.3 počisti stare cestne ploščice, da dobijo interpolirane višine čez predore in mostove.
        req.transaction?.objectStore(ROAD_TILES_STORE).clear();
      }
      if (!db.objectStoreNames.contains(TERRAIN_TILES_STORE)) {
        db.createObjectStore(TERRAIN_TILES_STORE, { keyPath: 'key' });
      } else if (oldVersion < 3) {
        req.transaction?.objectStore(TERRAIN_TILES_STORE).clear();
      }
      if (!db.objectStoreNames.contains(RIDE_HEATMAP_STORE)) {
        db.createObjectStore(RIDE_HEATMAP_STORE, { keyPath: 'key' });
      }
    };
  });
  return dbPromise;
}

export async function saveRoadTile(tile: RoadTileData): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(ROAD_TILES_STORE, 'readwrite');
    tx.objectStore(ROAD_TILES_STORE).put(tile);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('Shranjevanje ploščice ni uspelo.'));
  });
}

export async function loadRoadTile(key: string): Promise<RoadTileData | null> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(ROAD_TILES_STORE, 'readonly');
    const req = tx.objectStore(ROAD_TILES_STORE).get(key);
    req.onsuccess = () => resolve((req.result as RoadTileData) ?? null);
    req.onerror = () => reject(req.error ?? new Error('Branje ploščice ni uspelo.'));
  });
}

export async function listRoadTileKeys(): Promise<string[]> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(ROAD_TILES_STORE, 'readonly');
    const req = tx.objectStore(ROAD_TILES_STORE).getAllKeys();
    req.onsuccess = () => resolve((req.result as string[]) ?? []);
    req.onerror = () => reject(req.error ?? new Error('Branje ključev ni uspelo.'));
  });
}

export async function saveTerrainTileBlob(key: string, blob: Blob): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(TERRAIN_TILES_STORE, 'readwrite');
    const rec: TerrainTileRecord = { key, blob, createdAt: Date.now() };
    tx.objectStore(TERRAIN_TILES_STORE).put(rec);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('Shranjevanje višinske ploščice ni uspelo.'));
  });
}

export async function loadTerrainTileBlob(key: string): Promise<Blob | null> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(TERRAIN_TILES_STORE, 'readonly');
    const req = tx.objectStore(TERRAIN_TILES_STORE).get(key);
    req.onsuccess = () => {
      const rec = req.result as TerrainTileRecord | undefined;
      resolve(rec?.blob ?? null);
    };
    req.onerror = () => reject(req.error ?? new Error('Branje višinske ploščice ni uspelo.'));
  });
}

export async function getOfflineStorageStats(): Promise<{
  roadTileCount: number;
  terrainTileCount: number;
  approxMb: number;
}> {
  const db = await openDb();
  const roadCount = await new Promise<number>((resolve) => {
    const tx = db.transaction(ROAD_TILES_STORE, 'readonly');
    const req = tx.objectStore(ROAD_TILES_STORE).count();
    req.onsuccess = () => resolve(req.result ?? 0);
    req.onerror = () => resolve(0);
  });
  const terrainCount = await new Promise<number>((resolve) => {
    const tx = db.transaction(TERRAIN_TILES_STORE, 'readonly');
    const req = tx.objectStore(TERRAIN_TILES_STORE).count();
    req.onsuccess = () => resolve(req.result ?? 0);
    req.onerror = () => resolve(0);
  });
  // Povprečna 5x5 km cestna ploščica ~1,1 MB, z13 Terrarium PNG ~0,11 MB.
  const approxMb = roadCount * 1.1 + terrainCount * 0.11;
  return { roadTileCount: roadCount, terrainTileCount: terrainCount, approxMb };
}

export async function clearAllOfflineTiles(): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([ROAD_TILES_STORE, TERRAIN_TILES_STORE], 'readwrite');
    tx.objectStore(ROAD_TILES_STORE).clear();
    tx.objectStore(TERRAIN_TILES_STORE).clear();
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('Brisanje predpomnilnika ni uspelo.'));
  });
}

export async function loadRideHeatmapCells(): Promise<RideHeatmapCellRecord[]> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(RIDE_HEATMAP_STORE, 'readonly');
    const req = tx.objectStore(RIDE_HEATMAP_STORE).getAll();
    req.onsuccess = () => resolve((req.result as RideHeatmapCellRecord[]) ?? []);
    req.onerror = () => reject(req.error ?? new Error('Branje naučenih poti ni uspelo.'));
  });
}

export async function saveRideHeatmapBatch(records: RideHeatmapCellRecord[]): Promise<void> {
  if (records.length === 0) return;
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(RIDE_HEATMAP_STORE, 'readwrite');
    const store = tx.objectStore(RIDE_HEATMAP_STORE);
    for (const r of records) {
      store.put(r);
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('Shranjevanje naučenih poti ni uspelo.'));
  });
}

export async function clearRideHeatmap(): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(RIDE_HEATMAP_STORE, 'readwrite');
    tx.objectStore(RIDE_HEATMAP_STORE).clear();
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('Brisanje naučenih poti ni uspelo.'));
  });
}
