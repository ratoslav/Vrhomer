import type { GeoPoint } from '../types';

const EARTH_RADIUS_M = 6371000;
const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;

export function haversineMeters(a: GeoPoint, b: GeoPoint): number {
  const dLat = (b.lat - a.lat) * DEG_TO_RAD;
  const dLon = (b.lon - a.lon) * DEG_TO_RAD;
  const lat1 = a.lat * DEG_TO_RAD;
  const lat2 = b.lat * DEG_TO_RAD;

  const sinDLat = Math.sin(dLat / 2);
  const sinDLon = Math.sin(dLon / 2);
  const h =
    sinDLat * sinDLat + Math.cos(lat1) * Math.cos(lat2) * sinDLon * sinDLon;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function bearingDeg(a: GeoPoint, b: GeoPoint): number {
  const lat1 = a.lat * DEG_TO_RAD;
  const lat2 = b.lat * DEG_TO_RAD;
  const dLon = (b.lon - a.lon) * DEG_TO_RAD;

  const y = Math.sin(dLon) * Math.cos(lat2);
  const x =
    Math.cos(lat1) * Math.sin(lat2) -
    Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);
  return ((Math.atan2(y, x) * RAD_TO_DEG) + 360) % 360;
}

export function headingDiffDeg(a: number, b: number): number {
  const d = Math.abs((((a - b) % 360) + 540) % 360 - 180);
  return d;
}

/** Pozitivno = zavoj desno, negativno = zavoj levo (-180..+180). */
export function signedTurnDeg(fromBearing: number, toBearing: number): number {
  return ((((toBearing - fromBearing) % 360) + 540) % 360) - 180;
}

export function movePoint(
  origin: GeoPoint,
  bearingDegrees: number,
  distanceMeters: number
): GeoPoint {
  const brng = bearingDegrees * DEG_TO_RAD;
  const lat1 = origin.lat * DEG_TO_RAD;
  const lon1 = origin.lon * DEG_TO_RAD;
  const angDist = distanceMeters / EARTH_RADIUS_M;

  const lat2 = Math.asin(
    Math.sin(lat1) * Math.cos(angDist) +
      Math.cos(lat1) * Math.sin(angDist) * Math.cos(brng)
  );
  const lon2 =
    lon1 +
    Math.atan2(
      Math.sin(brng) * Math.sin(angDist) * Math.cos(lat1),
      Math.cos(angDist) - Math.sin(lat1) * Math.sin(lat2)
    );

  return {
    lat: lat2 * RAD_TO_DEG,
    lon: lon2 * RAD_TO_DEG,
  };
}

export function projectPointToSegment(
  p: GeoPoint,
  a: GeoPoint,
  b: GeoPoint
): { lat: number; lon: number; t: number; distMeters: number } {
  const midLat = ((a.lat + b.lat) * 0.5) * DEG_TO_RAD;
  const mPerDegLat = 111132.92;
  const mPerDegLon = 111412.84 * Math.cos(midLat);

  const ax = 0;
  const ay = 0;
  const bx = (b.lon - a.lon) * mPerDegLon;
  const by = (b.lat - a.lat) * mPerDegLat;
  const px = (p.lon - a.lon) * mPerDegLon;
  const py = (p.lat - a.lat) * mPerDegLat;

  const segLenSq = bx * bx + by * by;
  let t = 0;
  if (segLenSq > 1e-9) {
    t = Math.max(0, Math.min(1, ((px - ax) * bx + (py - ay) * by) / segLenSq));
  }

  const cx = ax + t * bx;
  const cy = ay + t * by;
  const distMeters = Math.hypot(px - cx, py - cy);

  return {
    lat: a.lat + t * (b.lat - a.lat),
    lon: a.lon + t * (b.lon - a.lon),
    t,
    distMeters,
  };
}

/**
 * Razdaljsko uteženo glajenje višinskega profila (dva prehoda trikotnega jedra ≈ Gauss).
 * Zanesljivo odstrani GPS višinski šum tudi pri neenakomernem razmiku točk.
 */
function smoothPass(
  distances: number[],
  elevations: number[],
  windowMeters: number
): number[] {
  const n = distances.length;
  const half = windowMeters * 0.5;
  const out = new Array<number>(n);

  let left = 0;
  let right = 0;

  for (let i = 0; i < n; i++) {
    const center = distances[i];
    while (left < i && center - distances[left] > half) {
      left++;
    }
    while (right + 1 < n && distances[right + 1] - center <= half) {
      right++;
    }

    let wSum = 0;
    let eSum = 0;
    for (let j = left; j <= right; j++) {
      const d = Math.abs(distances[j] - center);
      const w = Math.max(0.05, 1 - d / (half + 1e-6));
      wSum += w;
      eSum += elevations[j] * w;
    }

    out[i] = wSum > 0 ? eSum / wSum : elevations[i];
  }

  return out;
}

export function smoothElevationsByDistance(
  distances: number[],
  elevations: number[],
  windowMeters: number
): number[] {
  const n = distances.length;
  if (n <= 2 || windowMeters <= 0) return elevations.slice();
  const pass1 = smoothPass(distances, elevations, windowMeters);
  return smoothPass(distances, pass1, windowMeters);
}

export function gradeColor(gradePct: number): string {
  if (gradePct < 4) return '#22c55e'; // zelena
  if (gradePct < 7) return '#eab308'; // rumena
  if (gradePct < 10) return '#f97316'; // oranžna
  return '#ef4444'; // rdeča
}

export function gradeGlow(gradePct: number): string {
  if (gradePct < 4) return 'rgba(34, 197, 94, 0.22)';
  if (gradePct < 7) return 'rgba(234, 179, 8, 0.24)';
  if (gradePct < 10) return 'rgba(249, 115, 22, 0.28)';
  return 'rgba(239, 68, 68, 0.34)';
}

export function hrZoneInfo(
  bpm: number,
  maxHr: number
): { zone: 1 | 2 | 3 | 4 | 5; label: string; color: string } {
  const safeMax = Math.max(120, Math.min(230, maxHr || 190));
  const pct = (bpm / safeMax) * 100;

  if (pct < 60) return { zone: 1, label: 'Z1 Regeneracija', color: '#94a3b8' };
  if (pct < 70) return { zone: 2, label: 'Z2 Aerobno', color: '#38bdf8' };
  if (pct < 80) return { zone: 3, label: 'Z3 Tempo', color: '#22c55e' };
  if (pct < 90) return { zone: 4, label: 'Z4 Prag', color: '#f97316' };
  return { zone: 5, label: 'Z5 Maksimum', color: '#ef4444' };
}

export function formatSlNumber(value: number, decimals = 1): string {
  return value.toFixed(decimals).replace('.', ',');
}

export function formatDistanceKm(meters: number): string {
  const km = Math.max(0, meters) / 1000;
  if (km >= 10) return `${formatSlNumber(km, 1)}`;
  return `${formatSlNumber(km, 2)}`;
}

export function formatDistanceShort(meters: number): string {
  const m = Math.max(0, Math.round(meters));
  if (m >= 1000) return `${formatSlNumber(m / 1000, 2)} km`;
  return `${m} m`;
}

export function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}
