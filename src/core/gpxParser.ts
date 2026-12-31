import type { DetectedClimb, GpxRoute, TrackPoint } from '../types';
import {
  bearingDeg,
  haversineMeters,
  smoothElevationsByDistance,
} from './geo';

/**
 * Razčleni .gpx datoteko, izračuna kumulativno Haversine razdaljo,
 * zgladi višinski profil (okno 50–100 m) in samodejno zazna klance
 * (min. vzpon 30 m, povprečni naklon > 3 %).
 */
export function parseGpx(
  xmlText: string,
  fileName = 'Uvožena ruta',
  smoothWindowMeters = 75
): GpxRoute {
  const parser = new DOMParser();
  const doc = parser.parseFromString(xmlText, 'application/xml');

  const parserError = doc.querySelector('parsererror');
  if (parserError) {
    throw new Error('Neveljavna GPX (XML) datoteka.');
  }

  const nameNode =
    doc.querySelector('trk > name') || doc.querySelector('metadata > name');
  const routeName =
    nameNode?.textContent?.trim() || fileName.replace(/\.gpx$/i, '');

  const trkpts = Array.from(doc.getElementsByTagName('trkpt'));
  const rawList = trkpts.length > 0 ? trkpts : Array.from(doc.getElementsByTagName('rtept'));

  if (rawList.length < 2) {
    throw new Error('GPX datoteka ne vsebuje dovolj točk (<trkpt>).');
  }

  const lats: number[] = [];
  const lons: number[] = [];
  const rawEles: number[] = [];
  const times: Array<number | undefined> = [];
  const distances: number[] = [];

  let cumDist = 0;

  for (const el of rawList) {
    const lat = Number.parseFloat(el.getAttribute('lat') ?? '');
    const lon = Number.parseFloat(el.getAttribute('lon') ?? '');
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;

    const eleText = el.getElementsByTagName('ele')[0]?.textContent;
    const parsedEle = eleText ? Number.parseFloat(eleText) : Number.NaN;
    const lastEle = rawEles.length > 0 ? rawEles[rawEles.length - 1] : 0;
    const ele = Number.isFinite(parsedEle) ? parsedEle : lastEle;

    const timeText = el.getElementsByTagName('time')[0]?.textContent;
    const timeMs = timeText ? Date.parse(timeText) : Number.NaN;

    if (lats.length > 0) {
      const seg = haversineMeters(
        { lat: lats[lats.length - 1], lon: lons[lons.length - 1] },
        { lat, lon }
      );
      // Preskoči popolnoma podvojene GPS točke.
      if (seg < 0.25) continue;
      cumDist += seg;
    }

    lats.push(lat);
    lons.push(lon);
    rawEles.push(ele);
    times.push(Number.isFinite(timeMs) ? timeMs : undefined);
    distances.push(cumDist);
  }

  if (lats.length < 2 || cumDist < 20) {
    throw new Error('GPX pot je prekratka za analizo naklona.');
  }

  const clampedWindow = Math.max(50, Math.min(100, smoothWindowMeters));
  const smoothedEles = smoothElevationsByDistance(
    distances,
    rawEles,
    clampedWindow
  );

  const points: TrackPoint[] = [];
  let totalGain = 0;

  for (let i = 0; i < lats.length; i++) {
    const bearing =
      i < lats.length - 1
        ? bearingDeg(
            { lat: lats[i], lon: lons[i] },
            { lat: lats[i + 1], lon: lons[i + 1] }
          )
        : i > 0
          ? points[i - 1].bearing
          : 0;

    if (i > 0) {
      const dEle = smoothedEles[i] - smoothedEles[i - 1];
      if (dEle > 0) totalGain += dEle;
    }

    points.push({
      lat: lats[i],
      lon: lons[i],
      rawEle: rawEles[i],
      ele: smoothedEles[i],
      dist: distances[i],
      time: times[i],
      bearing,
    });
  }

  const climbs = detectClimbs(points);

  return {
    name: routeName,
    points,
    totalDist: cumDist,
    totalGain,
    smoothWindowMeters: clampedWindow,
    climbs,
  };
}

/**
 * Zazna vse klance na ruti:
 * - minimalni višinski vzpon: 30 m
 * - povprečni naklon: > 3,0 %
 * - tolerira kratke ravnine / mikro-spuste sredi vzpona.
 */
export function detectClimbs(points: TrackPoint[]): DetectedClimb[] {
  if (points.length < 3) return [];

  const totalDist = points[points.length - 1].dist;
  const sampleStep = 20;

  const sampleAt = (dist: number): number => {
    const d = Math.max(0, Math.min(totalDist, dist));
    let lo = 0;
    let hi = points.length - 1;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (points[mid].dist <= d) lo = mid;
      else hi = mid;
    }
    const p0 = points[lo];
    const p1 = points[Math.min(lo + 1, points.length - 1)];
    const span = p1.dist - p0.dist;
    return span > 1e-6
      ? p0.ele + ((p1.ele - p0.ele) * (d - p0.dist)) / span
      : p0.ele;
  };

  const samples: Array<{ d: number; ele: number; grade: number }> = [];
  for (let d = 0; d <= totalDist; d += sampleStep) {
    const e0 = sampleAt(Math.max(0, d - 25));
    const e1 = sampleAt(Math.min(totalDist, d + 25));
    const span = Math.min(totalDist, d + 25) - Math.max(0, d - 25);
    const grade = span > 5 ? ((e1 - e0) / span) * 100 : 0;
    samples.push({ d, ele: sampleAt(d), grade });
  }

  const rawSegments: Array<{ startIdx: number; endIdx: number }> = [];
  let inClimb = false;
  let startIdx = 0;
  let peakIdx = 0;
  let peakEle = -Infinity;
  let dropSincePeak = 0;
  let flatDist = 0;

  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];

    if (!inClimb) {
      if (s.grade >= 2.2) {
        inClimb = true;
        startIdx = Math.max(0, i - 1);
        peakIdx = i;
        peakEle = s.ele;
        dropSincePeak = 0;
        flatDist = 0;
      }
    } else {
      if (s.ele >= peakEle) {
        peakEle = s.ele;
        peakIdx = i;
        dropSincePeak = 0;
        flatDist = 0;
      } else {
        dropSincePeak = peakEle - s.ele;
      }

      if (s.grade < 1.0) {
        flatDist += sampleStep;
      } else {
        flatDist = 0;
      }

      const endByDrop = dropSincePeak >= 14;
      const endByFlat = flatDist >= 260 && s.d - samples[peakIdx].d >= 100;

      if (endByDrop || endByFlat) {
        if (peakIdx > startIdx) {
          rawSegments.push({ startIdx, endIdx: peakIdx });
        }
        inClimb = false;
        dropSincePeak = 0;
        flatDist = 0;
      }
    }
  }

  if (inClimb && peakIdx > startIdx) {
    rawSegments.push({ startIdx, endIdx: peakIdx });
  }

  // Združi zaporedna odseka, če je med njima le kratek ravni odsek (< 300 m) in majhen spust (< 18 m).
  const merged: Array<{ startIdx: number; endIdx: number }> = [];
  for (const seg of rawSegments) {
    const prev = merged[merged.length - 1];
    if (prev) {
      const gapDist = samples[seg.startIdx].d - samples[prev.endIdx].d;
      const gapDrop = samples[prev.endIdx].ele - samples[seg.startIdx].ele;
      if (gapDist <= 300 && gapDrop <= 18) {
        if (samples[seg.endIdx].ele >= samples[prev.endIdx].ele) {
          prev.endIdx = seg.endIdx;
        }
        continue;
      }
    }
    merged.push({ ...seg });
  }

  const climbs: DetectedClimb[] = [];

  for (const seg of merged) {
    // Rahlo obreži ravne začetke/konce.
    let sIdx = seg.startIdx;
    let eIdx = seg.endIdx;
    while (sIdx < eIdx && samples[sIdx].grade < 1.5) sIdx++;
    while (eIdx > sIdx && samples[eIdx].grade < 1.2) eIdx--;

    const startD = samples[sIdx].d;
    const endD = samples[eIdx].d;
    const lengthMeters = endD - startD;
    const startEle = samples[sIdx].ele;
    const endEle = samples[eIdx].ele;
    const gainMeters = endEle - startEle;
    const avgGrade = lengthMeters > 10 ? (gainMeters / lengthMeters) * 100 : 0;

    if (gainMeters < 30 || avgGrade <= 3.0 || lengthMeters < 120) continue;

    let maxGrade = 0;
    for (let k = sIdx; k <= eIdx; k++) {
      if (samples[k].grade > maxGrade) maxGrade = samples[k].grade;
    }

    const idx = climbs.length + 1;
    climbs.push({
      index: idx,
      name: `Klanec ${idx}`,
      startDist: startD,
      endDist: endD,
      startEle,
      endEle,
      lengthMeters,
      gainMeters,
      avgGrade,
      maxGrade,
    });
  }

  return climbs;
}
