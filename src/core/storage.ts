import type { SavedGraphMeta, SerializedGraph } from '../types';

const DB_NAME = 'vrhomer-offline-db';
const DB_VERSION = 1;
const STORE_NAME = 'graphs';

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB ni na voljo.'));
    req.onsuccess = () => resolve(req.result);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'id' });
      }
    };
  });
}

export async function saveGraphToDb(graph: SerializedGraph): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).put(graph);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('Shranjevanje v IndexedDB ni uspelo.'));
  });
}

export async function loadGraphFromDb(
  id: string
): Promise<SerializedGraph | null> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const req = tx.objectStore(STORE_NAME).get(id);
    req.onsuccess = () => resolve((req.result as SerializedGraph) ?? null);
    req.onerror = () => reject(req.error ?? new Error('Branje iz IndexedDB ni uspelo.'));
  });
}

export async function listSavedGraphs(): Promise<SavedGraphMeta[]> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const req = tx.objectStore(STORE_NAME).getAll();
    req.onsuccess = () => {
      const rows = (req.result as SerializedGraph[]) ?? [];
      const metas = rows
        .map<SavedGraphMeta>((g) => ({
          id: g.id,
          name: g.name,
          createdAt: g.createdAt,
          centerLat: g.centerLat,
          centerLon: g.centerLon,
          radiusKm: g.radiusKm,
          nodeCount: g.nodes.length,
          edgeCount: g.edges.length,
        }))
        .sort((a, b) => b.createdAt - a.createdAt);
      resolve(metas);
    };
    req.onerror = () => reject(req.error ?? new Error('Branje seznama grafov ni uspelo.'));
  });
}

export async function deleteGraphFromDb(id: string): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('Brisanje grafa ni uspelo.'));
  });
}
