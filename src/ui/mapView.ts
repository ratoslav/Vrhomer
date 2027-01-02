import type {
  ClimbSnapshot,
  GeoPoint,
  GpxRoute,
  MapBaseStyle,
  ProfileInspectPoint,
  RoadGraph,
} from '../types';
import { formatDistanceShort, formatSlNumber, gradeColor } from '../core/geo';

const TILE_SIZE = 256;
const AUTO_RECENTER_MS = 6000; // 6 sekund neaktivnosti -> gladka vrnitev na GPS lokacijo

function latLonToWorldPx(lat: number, lon: number, zoom: number): { x: number; y: number } {
  const scale = TILE_SIZE * Math.pow(2, zoom);
  const x = ((lon + 180) / 360) * scale;
  const sinLat = Math.sin((lat * Math.PI) / 180);
  const y =
    (0.5 - Math.log((1 + sinLat) / (1 - sinLat)) / (4 * Math.PI)) * scale;
  return { x, y };
}

function worldPxToLatLon(x: number, y: number, zoom: number): GeoPoint {
  const scale = TILE_SIZE * Math.pow(2, zoom);
  const lon = (x / scale) * 360 - 180;
  const n = Math.PI - (2 * Math.PI * y) / scale;
  const lat = (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
  return { lat, lon };
}

function pointToSegDistPx(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-6) return Math.hypot(px - ax, py - ay);
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
  return Math.hypot(px - (ax + dx * t), py - (ay + dy * t));
}

function getHighwayStyle(highway: string): { width: number; color: string; dashed?: boolean } {
  switch (highway) {
    case 'primary':
      return { width: 4.5, color: '#475569' };
    case 'secondary':
      return { width: 3.8, color: '#475569' };
    case 'tertiary':
      return { width: 3.2, color: '#3b4557' };
    case 'unclassified':
      return { width: 2.5, color: '#334155' };
    case 'residential':
      return { width: 2.1, color: '#2b3545' };
    case 'cycleway':
      return { width: 2.2, color: '#0ea5e9', dashed: true };
    case 'track':
      return { width: 2.0, color: '#78624b', dashed: true };
    case 'service':
      return { width: 1.9, color: '#334155' };
    case 'path':
    case 'footway':
    case 'steps':
      return { width: 1.5, color: '#6b5b49', dashed: true };
    default:
      return { width: 1.8, color: '#2d3748' };
  }
}

function buildTileUrl(style: MapBaseStyle, z: number, x: number, y: number): string {
  const sub = ['a', 'b', 'c'][(x + y) % 3];
  if (style === 'cyclosm') {
    return `https://${sub}.tile-cyclosm.openstreetmap.fr/cyclosm/${z}/${x}/${y}.png`;
  }
  if (style === 'opentopo') {
    return `https://${sub}.tile.opentopomap.org/${z}/${x}/${y}.png`;
  }
  return `https://tile.openstreetmap.org/${z}/${x}/${y}.png`;
}

function tileFilterForStyle(style: MapBaseStyle): string {
  if (style === 'cyclosm') {
    // Temna OLED prilagoditev CyclOSM: ceste, makadami in izohipse ostanejo zelo jasni!
    return 'invert(1) hue-rotate(180deg) brightness(0.82) contrast(1.06) saturate(0.85)';
  }
  if (style === 'opentopo') {
    return 'invert(1) hue-rotate(180deg) brightness(0.84) contrast(1.08) saturate(0.75)';
  }
  return 'invert(1) hue-rotate(180deg) brightness(0.74) contrast(0.96) saturate(0.35)';
}

/**
 * Visoko-ločljivosten (DPR) interaktivni Canvas zemljevid:
 * - Podlage: CyclOSM (kolesarska + makadam + gozdne poti), OpenTopoMap (izohipse + gozd), Temni OSM.
 * - Prost premik s prsti/miško (pan) + 2-prstni pinch-zoom + kolešček.
 * - Samodejno gladko vračanje na mojo GPS lokacijo po 6 sekundah neaktivnosti.
 * - Izris celotne barvne linije do dejanskega vrha klanca + zastavica vrha.
 */
export class MapView {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private resizeObserver: ResizeObserver;

  private zoom = 15.0;
  private headingUp = true;
  private tilesEnabled = true;
  private baseStyle: MapBaseStyle = 'cyclosm';
  private anchorYRatio = 0.66;

  // Stanje prostega premikanja (pan/pinch) in samodejnega vračanja (ZOOM OSTANE TAK, KOT GA NASTAVIŠ!)
  private freePan = false;
  private panCenter: GeoPoint | null = null;
  private lockedRotRad = 0;
  private recenterTimer: number | null = null;
  private recenterAnim: {
    startMs: number;
    durationMs: number;
    fromLat: number;
    fromLon: number;
  } | null = null;

  private activePointers = new Map<number, { x: number; y: number }>();
  private lastPinchDist = 0;
  private tapCandidate: { id: number; startX: number; startY: number } | null = null;
  private lastCameraState: {
    anchorX: number;
    anchorY: number;
    rotRad: number;
    camWorldX: number;
    camWorldY: number;
  } | null = null;

  // Predfiltrirane ploščice (filter se izvede SAMO ENKRAT ob prenosu -> ogromen prihranek GPU baterije!)
  private tileCache = new Map<string, HTMLCanvasElement | null>();
  private tileLoading = new Set<string>();
  private tileFailed = new Set<string>();

  private lastSnapshot: ClimbSnapshot | null = null;
  private fallbackCenter: GeoPoint = { lat: 45.956, lon: 13.6484 };
  private lastGraph: RoadGraph | null = null;
  private lastGpx: GpxRoute | null = null;
  private alternativeRoutes: GpxRoute[] = [];
  private altBadgePoints: Array<GeoPoint | null> = [];
  private inspectPoint: ProfileInspectPoint | null = null;
  private smoothHeadingRad: number | null = null;

  private onFreePanChange?: (isFreePan: boolean) => void;
  private onZoomChange?: (zoom: number) => void;
  private onSelectAlternativeRoute?: (index: number) => void;

  constructor(
    canvas: HTMLCanvasElement,
    callbacks?: {
      onFreePanChange?: (isFreePan: boolean) => void;
      onZoomChange?: (zoom: number) => void;
      onSelectAlternativeRoute?: (index: number) => void;
    }
  ) {
    this.canvas = canvas;
    this.onFreePanChange = callbacks?.onFreePanChange;
    this.onZoomChange = callbacks?.onZoomChange;
    this.onSelectAlternativeRoute = callbacks?.onSelectAlternativeRoute;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Map Canvas 2D context ni na voljo.');
    this.ctx = ctx;

    this.resizeObserver = new ResizeObserver(() => {
      this.redraw();
    });
    if (canvas.parentElement) {
      this.resizeObserver.observe(canvas.parentElement);
    }

    this.bindInteractions();
  }

  destroy(): void {
    this.resizeObserver.disconnect();
    if (this.recenterTimer !== null) window.clearTimeout(this.recenterTimer);
  }

  setFallbackCenter(pt: GeoPoint): void {
    this.fallbackCenter = pt;
    this.redraw();
  }

  setZoom(zoom: number, fromUser = false): void {
    const next = Math.max(11.5, Math.min(18.0, zoom));
    this.zoom = next;
    if (fromUser) {
      this.onZoomChange?.(next);
      if (this.freePan) this.scheduleAutoRecenter();
    }
    this.redraw();
  }

  zoomIn(): void {
    this.setZoom(this.zoom + 0.65, true);
  }

  zoomOut(): void {
    this.setZoom(this.zoom - 0.65, true);
  }

  setHeadingUp(val: boolean): void {
    this.headingUp = val;
    this.redraw();
  }

  setTilesEnabled(val: boolean): void {
    this.tilesEnabled = val;
    this.redraw();
  }

  setBaseStyle(style: MapBaseStyle): void {
    if (this.baseStyle !== style) {
      this.baseStyle = style;
      this.tileCache.clear();
      this.tileLoading.clear();
      this.tileFailed.clear();
      this.redraw();
    }
  }

  setAnchorYRatio(ratio: number): void {
    this.anchorYRatio = Math.max(0.25, Math.min(0.8, ratio));
    this.redraw();
  }

  setAlternativeRoutes(routes: GpxRoute[]): void {
    this.alternativeRoutes = routes;
    this.recomputeAltBadges();
    this.redraw();
  }

  private recomputeAltBadges(): void {
    const active = this.lastGpx;
    this.altBadgePoints = this.alternativeRoutes.map((alt) => {
      if (!alt || alt === active || alt.points.length < 3) return null;
      const pts = alt.points;
      const iStart = Math.max(1, Math.floor(pts.length * 0.16));
      const iEnd = Math.min(pts.length - 2, Math.floor(pts.length * 0.84));
      if (!active || active.points.length < 2) {
        const mid = pts[Math.floor(pts.length * 0.5)];
        return { lat: mid.lat, lon: mid.lon };
      }
      // Najdi točko na alternativi, ki je najbolj ločena od aktivne poti (kot Google Maps oznaka!)
      const activeStride = Math.max(1, Math.floor(active.points.length / 40));
      const altStride = Math.max(1, Math.floor((iEnd - iStart) / 28));
      let bestPt = pts[Math.floor((iStart + iEnd) * 0.5)];
      let bestMinSq = -1;
      for (let i = iStart; i <= iEnd; i += altStride) {
        const p = pts[i];
        let minSq = Infinity;
        for (let j = 0; j < active.points.length; j += activeStride) {
          const q = active.points[j];
          const dLat = p.lat - q.lat;
          const dLon = (p.lon - q.lon) * 0.7;
          const sq = dLat * dLat + dLon * dLon;
          if (sq < minSq) minSq = sq;
        }
        if (minSq > bestMinSq) {
          bestMinSq = minSq;
          bestPt = p;
        }
      }
      return { lat: bestPt.lat, lon: bestPt.lon };
    });
  }

  /** Prikaže točko iz drsenja po profilu neposredno na zemljevidu in centrira nanjo. */
  setInspectPoint(point: ProfileInspectPoint | null): void {
    this.inspectPoint = point;
    if (point) {
      this.enterFreePan();
      this.panCenter = { lat: point.lat, lon: point.lon };
      this.scheduleAutoRecenter();
    }
    this.redraw();
  }

  isFreePan(): boolean {
    return this.freePan;
  }

  /** Takojšnja gladka vrnitev na uporabnikovo GPS lokacijo (brez spreminjanja nastavljenega zooma!). */
  recenterNow(): void {
    if (this.recenterTimer !== null) {
      window.clearTimeout(this.recenterTimer);
      this.recenterTimer = null;
    }
    if (this.panCenter) {
      this.recenterAnim = {
        startMs: performance.now(),
        durationMs: 420,
        fromLat: this.panCenter.lat,
        fromLon: this.panCenter.lon,
      };
      this.freePan = false;
      this.onFreePanChange?.(false);
      this.stepRecenterAnim();
    } else {
      this.freePan = false;
      this.onFreePanChange?.(false);
      this.redraw();
    }
  }

  private stepRecenterAnim(): void {
    const tick = () => {
      if (!this.recenterAnim) return;
      const now = performance.now();
      const t = Math.min(1, (now - this.recenterAnim.startMs) / this.recenterAnim.durationMs);
      const ease = 1 - Math.pow(1 - t, 3);
      const live = this.getLiveCenter();
      this.panCenter = {
        lat: this.recenterAnim.fromLat + (live.lat - this.recenterAnim.fromLat) * ease,
        lon: this.recenterAnim.fromLon + (live.lon - this.recenterAnim.fromLon) * ease,
      };
      this.redraw();
      if (t < 1) {
        requestAnimationFrame(tick);
      } else {
        this.recenterAnim = null;
        this.panCenter = null;
        this.redraw();
      }
    };
    requestAnimationFrame(tick);
  }

  private getLiveCenter(): GeoPoint {
    if (this.lastSnapshot) {
      return { lat: this.lastSnapshot.lat, lon: this.lastSnapshot.lon };
    }
    return this.fallbackCenter;
  }

  private enterFreePan(): void {
    this.recenterAnim = null;
    if (!this.freePan) {
      this.freePan = true;
      this.panCenter = { ...this.getLiveCenter() };
      this.lockedRotRad = this.headingUp ? (this.smoothHeadingRad ?? 0) : 0;
      this.onFreePanChange?.(true);
    }
    this.scheduleAutoRecenter();
  }

  private scheduleAutoRecenter(): void {
    if (this.recenterTimer !== null) {
      window.clearTimeout(this.recenterTimer);
    }
    this.recenterTimer = window.setTimeout(() => {
      this.recenterTimer = null;
      if (this.activePointers.size === 0) {
        this.recenterNow();
      } else {
        this.scheduleAutoRecenter();
      }
    }, AUTO_RECENTER_MS);
  }

  private bindInteractions(): void {
    const el = this.canvas;
    el.style.touchAction = 'none';

    el.addEventListener('pointerdown', (e) => {
      el.setPointerCapture(e.pointerId);
      this.activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (this.activePointers.size === 1) {
        this.tapCandidate = { id: e.pointerId, startX: e.clientX, startY: e.clientY };
      } else {
        this.tapCandidate = null;
      }
      if (this.activePointers.size === 2) {
        const pts = Array.from(this.activePointers.values());
        this.lastPinchDist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
      }
    });

    el.addEventListener('pointermove', (e) => {
      const prev = this.activePointers.get(e.pointerId);
      if (!prev) return;

      const curr = { x: e.clientX, y: e.clientY };

      if (this.tapCandidate && this.tapCandidate.id === e.pointerId) {
        if (Math.hypot(curr.x - this.tapCandidate.startX, curr.y - this.tapCandidate.startY) > 9) {
          this.tapCandidate = null;
        }
      }

      if (this.activePointers.size === 1) {
        const dx = curr.x - prev.x;
        const dy = curr.y - prev.y;
        if (Math.hypot(dx, dy) > 1.2) {
          this.enterFreePan();
          this.panByScreenDelta(dx, dy);
        }
      } else if (this.activePointers.size === 2) {
        this.activePointers.set(e.pointerId, curr);
        const pts = Array.from(this.activePointers.values());
        const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
        if (this.lastPinchDist > 10 && dist > 10) {
          const ratio = dist / this.lastPinchDist;
          this.zoom = Math.max(11.5, Math.min(18.0, this.zoom + Math.log2(ratio)));
          this.onZoomChange?.(this.zoom);
          if (this.freePan) this.scheduleAutoRecenter();
          this.redraw();
        }
        this.lastPinchDist = dist;
        return;
      }

      this.activePointers.set(e.pointerId, curr);
    });

    const endPointer = (e: PointerEvent) => {
      const isCleanTap =
        e.type === 'pointerup' &&
        this.tapCandidate !== null &&
        this.tapCandidate.id === e.pointerId &&
        this.activePointers.size === 1;
      this.tapCandidate = null;
      this.activePointers.delete(e.pointerId);
      if (this.activePointers.size < 2) {
        this.lastPinchDist = 0;
      }
      if (isCleanTap) {
        this.trySelectAlternativeAtClientPoint(e.clientX, e.clientY);
      }
      if (this.freePan && this.activePointers.size === 0) {
        this.scheduleAutoRecenter();
      }
    };

    el.addEventListener('pointerup', endPointer);
    el.addEventListener('pointercancel', endPointer);

    el.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        const delta = e.deltaY < 0 ? 0.45 : -0.45;
        this.setZoom(this.zoom + delta, true);
      },
      { passive: false }
    );
  }

  private panByScreenDelta(dx: number, dy: number): void {
    const center = this.panCenter ?? this.getLiveCenter();
    const rot = this.lockedRotRad;
    // Obratna rotacija zaslonskega premika v koordinatni sistem zemljevida.
    const cos = Math.cos(-rot);
    const sin = Math.sin(-rot);
    const wxDelta = dx * cos - dy * sin;
    const wyDelta = dx * sin + dy * cos;

    const world = latLonToWorldPx(center.lat, center.lon, this.zoom);
    this.panCenter = worldPxToLatLon(world.x - wxDelta, world.y - wyDelta, this.zoom);
    this.redraw();
  }

  private trySelectAlternativeAtClientPoint(clientX: number, clientY: number): void {
    if (
      !this.onSelectAlternativeRoute ||
      this.alternativeRoutes.length < 2 ||
      !this.lastCameraState
    ) {
      return;
    }

    const rect = this.canvas.getBoundingClientRect();
    const sx = clientX - rect.left;
    const sy = clientY - rect.top;
    const cam = this.lastCameraState;

    const dx = sx - cam.anchorX;
    const dy = sy - cam.anchorY;
    const cos = Math.cos(-cam.rotRad);
    const sin = Math.sin(-cam.rotRad);
    const tapWorldX = cam.camWorldX + dx * cos - dy * sin;
    const tapWorldY = cam.camWorldY + dx * sin + dy * cos;

    const minDistToRoutePx = (route: GpxRoute | null): number => {
      if (!route || route.points.length < 2) return Infinity;
      const pts = route.points;
      let best = Infinity;
      let prev = latLonToWorldPx(pts[0].lat, pts[0].lon, this.zoom);
      for (let i = 1; i < pts.length; i++) {
        const curr = latLonToWorldPx(pts[i].lat, pts[i].lon, this.zoom);
        const d = pointToSegDistPx(tapWorldX, tapWorldY, prev.x, prev.y, curr.x, curr.y);
        if (d < best) best = d;
        prev = curr;
      }
      return best;
    };

    const activeDistPx = minDistToRoutePx(this.lastGpx);
    let bestIdx = -1;
    let bestScore = Infinity;

    for (let i = 0; i < this.alternativeRoutes.length; i++) {
      const alt = this.alternativeRoutes[i];
      if (!alt || alt === this.lastGpx) continue;

      const badge = this.altBadgePoints[i];
      let badgeDist = Infinity;
      if (badge) {
        const bp = latLonToWorldPx(badge.lat, badge.lon, this.zoom);
        badgeDist = Math.hypot(tapWorldX - bp.x, tapWorldY - bp.y);
      }

      if (badgeDist <= 30 && badgeDist < bestScore) {
        bestScore = badgeDist;
        bestIdx = i;
        continue;
      }

      const lineDist = minDistToRoutePx(alt);
      if (lineDist <= 24 && lineDist + 4 < activeDistPx && lineDist < bestScore) {
        bestScore = lineDist;
        bestIdx = i;
      }
    }

    if (bestIdx >= 0) {
      this.onSelectAlternativeRoute(bestIdx);
    }
  }

  update(
    snap: ClimbSnapshot | null,
    graph: RoadGraph | null,
    gpx: GpxRoute | null
  ): void {
    const gpxChanged = gpx !== this.lastGpx;
    this.lastSnapshot = snap;
    this.lastGraph = graph;
    this.lastGpx = gpx;
    if (gpxChanged && this.alternativeRoutes.length > 0) {
      this.recomputeAltBadges();
    }
    this.redraw();
  }

  private getTile(z: number, x: number, y: number): HTMLCanvasElement | null {
    const maxTile = 1 << z;
    if (y < 0 || y >= maxTile) return null;
    const wrappedX = ((x % maxTile) + maxTile) % maxTile;
    const style = this.baseStyle;
    const key = `${style}/${z}/${wrappedX}/${y}`;
    if (this.tileFailed.has(key)) return null;

    const cached = this.tileCache.get(key);
    if (cached) return cached;
    if (this.tileLoading.has(key)) return null;

    this.tileLoading.add(key);
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.src = buildTileUrl(style, z, wrappedX, y);
    img.onload = () => {
      this.tileLoading.delete(key);
      // Uporabi temni OLED filter SAMO ENKRAT in shrani predfiltrirano ploščico -> ogromen prihranek GPU!
      const off = document.createElement('canvas');
      off.width = TILE_SIZE;
      off.height = TILE_SIZE;
      const octx = off.getContext('2d');
      if (octx) {
        octx.filter = tileFilterForStyle(style);
        octx.drawImage(img, 0, 0, TILE_SIZE, TILE_SIZE);
        octx.filter = 'none';
      }
      this.tileCache.set(key, off);
      if (this.tileCache.size > 72) {
        const oldest = this.tileCache.keys().next().value;
        if (oldest) this.tileCache.delete(oldest);
      }
      this.redraw();
    };
    img.onerror = () => {
      this.tileLoading.delete(key);
      this.tileFailed.add(key);
    };
    return null;
  }

  private redraw(): void {
    const parent = this.canvas.parentElement;
    if (!parent) return;

    const width = Math.max(120, Math.floor(parent.clientWidth));
    const height = Math.max(80, Math.floor(parent.clientHeight));
    // Omeji DPR na 2 za občutno nižjo porabo GPU/baterije na telefonu.
    const dpr = Math.max(1, Math.min(2, window.devicePixelRatio || 1));

    if (this.canvas.width !== width * dpr || this.canvas.height !== height * dpr) {
      this.canvas.width = width * dpr;
      this.canvas.height = height * dpr;
    }

    const ctx = this.ctx;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    ctx.fillStyle = '#06080c';
    ctx.fillRect(0, 0, width, height);

    const snap = this.lastSnapshot;
    const livePos = this.getLiveCenter();
    const cameraPos = this.panCenter ?? livePos;

    if (snap && !this.freePan) {
      const targetRad = this.headingUp ? (-snap.headingDeg * Math.PI) / 180 : 0;
      if (this.smoothHeadingRad === null) {
        this.smoothHeadingRad = targetRad;
      } else {
        let delta = targetRad - this.smoothHeadingRad;
        while (delta > Math.PI) delta -= Math.PI * 2;
        while (delta < -Math.PI) delta += Math.PI * 2;
        this.smoothHeadingRad += delta * 0.28;
      }
    }

    const rotRad = this.freePan
      ? this.lockedRotRad
      : this.headingUp
        ? (this.smoothHeadingRad ?? 0)
        : 0;

    const anchorX = width * 0.5;
    const anchorY =
      this.freePan || !this.headingUp
        ? height * Math.min(0.5, this.anchorYRatio)
        : height * this.anchorYRatio;

    const camWorld = latLonToWorldPx(cameraPos.lat, cameraPos.lon, this.zoom);
    this.lastCameraState = {
      anchorX,
      anchorY,
      rotRad,
      camWorldX: camWorld.x,
      camWorldY: camWorld.y,
    };

    ctx.save();
    ctx.translate(anchorX, anchorY);
    ctx.rotate(rotRad);
    ctx.translate(-camWorld.x, -camWorld.y);

    // 1) Podlaga (CyclOSM / OpenTopoMap / Temni OSM)
    if (this.tilesEnabled && navigator.onLine) {
      const maxZ = this.baseStyle === 'opentopo' ? 16 : 17;
      const tileZ = Math.max(11, Math.min(maxZ, Math.round(this.zoom)));
      const tileScale = Math.pow(2, this.zoom - tileZ);
      const drawSize = TILE_SIZE * tileScale;
      const radiusPx = Math.hypot(width, height) * 0.9;

      const tx0 = Math.floor((camWorld.x - radiusPx) / drawSize);
      const tx1 = Math.floor((camWorld.x + radiusPx) / drawSize);
      const ty0 = Math.floor((camWorld.y - radiusPx) / drawSize);
      const ty1 = Math.floor((camWorld.y + radiusPx) / drawSize);

      ctx.save();
      ctx.globalAlpha = 0.78;
      for (let tx = tx0; tx <= tx1; tx++) {
        for (let ty = ty0; ty <= ty1; ty++) {
          const tileCanvas = this.getTile(tileZ, tx, ty);
          if (tileCanvas) {
            ctx.drawImage(
              tileCanvas,
              tx * drawSize,
              ty * drawSize,
              drawSize + 0.5,
              drawSize + 0.5
            );
          }
        }
      }
      ctx.restore();
    } else {
      // Subtilna offline mreža
      const gridStep = 120;
      const radiusPx = Math.hypot(width, height);
      const gx0 = Math.floor((camWorld.x - radiusPx) / gridStep) * gridStep;
      const gx1 = Math.ceil((camWorld.x + radiusPx) / gridStep) * gridStep;
      const gy0 = Math.floor((camWorld.y - radiusPx) / gridStep) * gridStep;
      const gy1 = Math.ceil((camWorld.y + radiusPx) / gridStep) * gridStep;
      ctx.strokeStyle = 'rgba(255,255,255,0.05)';
      ctx.lineWidth = 1;
      for (let x = gx0; x <= gx1; x += gridStep) {
        ctx.beginPath();
        ctx.moveTo(x, gy0);
        ctx.lineTo(x, gy1);
        ctx.stroke();
      }
      for (let y = gy0; y <= gy1; y += gridStep) {
        ctx.beginPath();
        ctx.moveTo(gx0, y);
        ctx.lineTo(gx1, y);
        ctx.stroke();
      }
    }

    // 2) Offline vektorska cestna + gozdna mreža (riši samo ko smo offline ali je spletna podlaga izklopljena;
    //    ko so CyclOSM/OpenTopo ploščice vklopljene in smo online, so vse ceste in steze že v podlagi -> 60 fps!).
    const showVectorBackdrop =
      Boolean(this.lastGraph) && (!this.tilesEnabled || !navigator.onLine);
    if (showVectorBackdrop && this.lastGraph) {
      const graph = this.lastGraph;
      const topLeft = worldPxToLatLon(
        camWorld.x - Math.hypot(width, height) * 0.6,
        camWorld.y - Math.hypot(width, height) * 0.6,
        this.zoom
      );
      const botRight = worldPxToLatLon(
        camWorld.x + Math.hypot(width, height) * 0.6,
        camWorld.y + Math.hypot(width, height) * 0.6,
        this.zoom
      );
      const g = graph.gridCellDeg;
      const minLatCell = Math.floor(Math.min(topLeft.lat, botRight.lat) / g);
      const maxLatCell = Math.floor(Math.max(topLeft.lat, botRight.lat) / g);
      const minLonCell = Math.floor(Math.min(topLeft.lon, botRight.lon) / g);
      const maxLonCell = Math.floor(Math.max(topLeft.lon, botRight.lon) / g);

      const skipMinor = this.zoom < 13.6;
      const buckets = new Map<
        string,
        { style: { width: number; color: string; dashed?: boolean }; segs: number[] }
      >();
      const drawnPairs = new Set<string>();
      let edgeCount = 0;

      outer: for (let la = minLatCell; la <= maxLatCell; la++) {
        for (let lo = minLonCell; lo <= maxLonCell; lo++) {
          const cellEdges = graph.spatialGrid.get(`${la}:${lo}`);
          if (!cellEdges) continue;
          for (const edge of cellEdges) {
            if (skipMinor && (edge.highway === 'path' || edge.highway === 'residential')) {
              continue;
            }
            const pairKey =
              edge.from < edge.to ? `${edge.from}|${edge.to}` : `${edge.to}|${edge.from}`;
            if (drawnPairs.has(pairKey)) continue;
            drawnPairs.add(pairKey);

            const a = graph.nodes.get(edge.from);
            const b = graph.nodes.get(edge.to);
            if (!a || !b) continue;

            const pa = latLonToWorldPx(a.lat, a.lon, this.zoom);
            const pb = latLonToWorldPx(b.lat, b.lon, this.zoom);
            const st = getHighwayStyle(edge.highway);
            const bKey = `${st.color}|${st.width}|${st.dashed ? 1 : 0}`;
            let bucket = buckets.get(bKey);
            if (!bucket) {
              bucket = { style: st, segs: [] };
              buckets.set(bKey, bucket);
            }
            bucket.segs.push(pa.x, pa.y, pb.x, pb.y);
            if (++edgeCount >= 3500) break outer;
          }
        }
      }

      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      for (const { style, segs } of buckets.values()) {
        ctx.save();
        if (style.dashed) ctx.setLineDash([4, 4]);
        ctx.strokeStyle = style.color;
        ctx.lineWidth = style.width;
        ctx.globalAlpha = 0.9;
        ctx.beginPath();
        for (let i = 0; i < segs.length; i += 4) {
          ctx.moveTo(segs[i], segs[i + 1]);
          ctx.lineTo(segs[i + 2], segs[i + 3]);
        }
        ctx.stroke();
        ctx.restore();
      }
    }

    // 3a) Alternativne predlagane poti (klikni neposredno na črto ali oznako za preklop — kot Google Maps!)
    if (this.alternativeRoutes.length > 1) {
      for (let i = 0; i < this.alternativeRoutes.length; i++) {
        const alt = this.alternativeRoutes[i];
        if (!alt || alt === this.lastGpx || alt.points.length < 2) continue;

        ctx.save();
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.strokeStyle = 'rgba(0, 0, 0, 0.72)';
        ctx.lineWidth = 8.5;
        ctx.beginPath();
        alt.points.forEach((pt, idx) => {
          const p = latLonToWorldPx(pt.lat, pt.lon, this.zoom);
          if (idx === 0) ctx.moveTo(p.x, p.y);
          else ctx.lineTo(p.x, p.y);
        });
        ctx.stroke();

        ctx.setLineDash([10, 6]);
        ctx.strokeStyle = 'rgba(56, 189, 248, 0.78)';
        ctx.lineWidth = 4.5;
        ctx.stroke();
        ctx.restore();
      }
    }

    // 3b) Celotna načrtovana ali GPX pot v ozadju
    if (this.lastGpx && this.lastGpx.points.length > 1) {
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.55)';
      ctx.lineWidth = 4.5;
      ctx.beginPath();
      this.lastGpx.points.forEach((pt, idx) => {
        const p = latLonToWorldPx(pt.lat, pt.lon, this.zoom);
        if (idx === 0) ctx.moveTo(p.x, p.y);
        else ctx.lineTo(p.x, p.y);
      });
      ctx.stroke();
    }

    // 4) Alternativni odcepi (črtkano oranžno v spust)
    if (snap) {
      for (const branch of snap.branchOverlays) {
        if (branch.coords.length < 2) continue;
        ctx.save();
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.setLineDash([7, 7]);
        ctx.strokeStyle = branch.isDescent ? '#f97316' : '#38bdf8';
        ctx.lineWidth = 4;
        ctx.beginPath();
        branch.coords.forEach((pt, idx) => {
          const p = latLonToWorldPx(pt.lat, pt.lon, this.zoom);
          if (idx === 0) ctx.moveTo(p.x, p.y);
          else ctx.lineTo(p.x, p.y);
        });
        ctx.stroke();
        ctx.restore();

        const start = latLonToWorldPx(branch.coords[0].lat, branch.coords[0].lon, this.zoom);
        ctx.fillStyle = branch.isDescent ? '#f97316' : '#38bdf8';
        ctx.strokeStyle = '#000000';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(start.x, start.y - 7);
        ctx.lineTo(start.x + 7, start.y);
        ctx.lineTo(start.x, start.y + 7);
        ctx.lineTo(start.x - 7, start.y);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
      }

      // 5) Aktivna pot obarvana po težavnosti naklona VSE DO DEJANSKEGA VRHA
      if (snap.routeOverlay.length >= 2) {
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.strokeStyle = 'rgba(0, 0, 0, 0.88)';
        ctx.lineWidth = 10;
        ctx.beginPath();
        snap.routeOverlay.forEach((pt, idx) => {
          const p = latLonToWorldPx(pt.lat, pt.lon, this.zoom);
          if (idx === 0) ctx.moveTo(p.x, p.y);
          else ctx.lineTo(p.x, p.y);
        });
        ctx.stroke();

        for (let i = 0; i < snap.routeOverlay.length - 1; i++) {
          const a = snap.routeOverlay[i];
          const b = snap.routeOverlay[i + 1];
          const pa = latLonToWorldPx(a.lat, a.lon, this.zoom);
          const pb = latLonToWorldPx(b.lat, b.lon, this.zoom);
          ctx.strokeStyle = gradeColor((a.gradePct + b.gradePct) * 0.5);
          ctx.lineWidth = 5.5;
          ctx.beginPath();
          ctx.moveTo(pa.x, pa.y);
          ctx.lineTo(pb.x, pb.y);
          ctx.stroke();
        }
      }

      // 6) Zastavica dejanskega vrha klanca in cilja
      if (snap.summitPoint) {
        this.drawSummitMarker(ctx, snap.summitPoint, rotRad);
      }
      if (snap.destinationPoint) {
        this.drawDestinationMarker(ctx, snap.destinationPoint, rotRad);
      }
    }

    // 6a) Klikabilne oznake alternativnih poti (npr. "13,2 km") — kot Google Maps
    if (this.alternativeRoutes.length > 1) {
      for (let i = 0; i < this.alternativeRoutes.length; i++) {
        const alt = this.alternativeRoutes[i];
        const bp = this.altBadgePoints[i];
        if (!alt || alt === this.lastGpx || !bp) continue;
        this.drawAltRouteBadge(ctx, bp, `${formatSlNumber(alt.totalDist / 1000, 1)} km`, rotRad);
      }
    }

    // 6b) Oznaka izbrane točke med drsenjem po višinskem profilu
    if (this.inspectPoint) {
      this.drawInspectPin(ctx, this.inspectPoint, rotRad);
    }

    // 7) Kolesarjeva dejanska GPS pozicija (v svetovnih koordinatah, da ostane na pravem mestu med pan-anjem!)
    const riderWorld = latLonToWorldPx(livePos.lat, livePos.lon, this.zoom);
    const riderHeadingRad = snap ? (snap.headingDeg * Math.PI) / 180 : 0;
    const riderColor =
      snap && snap.currentGradePct >= 0 ? gradeColor(snap.currentGradePct) : '#38bdf8';

    ctx.save();
    ctx.translate(riderWorld.x, riderWorld.y);
    ctx.rotate(riderHeadingRad);

    const halo = ctx.createRadialGradient(0, 0, 4, 0, 0, 26);
    halo.addColorStop(0, `${riderColor}99`);
    halo.addColorStop(1, `${riderColor}00`);
    ctx.fillStyle = halo;
    ctx.beginPath();
    ctx.arc(0, 0, 26, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = '#000000';
    ctx.beginPath();
    ctx.moveTo(0, -15);
    ctx.lineTo(12, 12);
    ctx.lineTo(0, 6);
    ctx.lineTo(-12, 12);
    ctx.closePath();
    ctx.fill();

    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.moveTo(0, -11.5);
    ctx.lineTo(8.5, 9);
    ctx.lineTo(0, 4.2);
    ctx.lineTo(-8.5, 9);
    ctx.closePath();
    ctx.fill();

    ctx.restore();
    ctx.restore();
  }

  private drawSummitMarker(
    ctx: CanvasRenderingContext2D,
    summit: GeoPoint,
    mapRotRad: number
  ): void {
    const p = latLonToWorldPx(summit.lat, summit.lon, this.zoom);
    ctx.save();
    ctx.translate(p.x, p.y);
    ctx.rotate(-mapRotRad);

    ctx.fillStyle = '#ef4444';
    ctx.strokeStyle = '#000000';
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.arc(0, 0, 10, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = '#ffffff';
    ctx.font = '800 11px Inter, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('V', 0, 0.5);
    ctx.restore();
  }

  private drawDestinationMarker(
    ctx: CanvasRenderingContext2D,
    dest: GeoPoint,
    mapRotRad: number
  ): void {
    const p = latLonToWorldPx(dest.lat, dest.lon, this.zoom);
    ctx.save();
    ctx.translate(p.x, p.y);
    ctx.rotate(-mapRotRad);

    ctx.fillStyle = '#22c55e';
    ctx.strokeStyle = '#000000';
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.arc(0, 0, 11, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = '#000000';
    ctx.font = '900 11px Inter, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('C', 0, 0.5);
    ctx.restore();
  }

  private drawAltRouteBadge(
    ctx: CanvasRenderingContext2D,
    pt: GeoPoint,
    text: string,
    mapRotRad: number
  ): void {
    const p = latLonToWorldPx(pt.lat, pt.lon, this.zoom);
    ctx.save();
    ctx.translate(p.x, p.y);
    ctx.rotate(-mapRotRad);

    ctx.font = '800 11px Inter, sans-serif';
    const tw = ctx.measureText(text).width;
    const bw = tw + 14;
    ctx.fillStyle = 'rgba(8, 22, 36, 0.94)';
    ctx.strokeStyle = '#38bdf8';
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.roundRect(-bw / 2, -11, bw, 22, 11);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = '#e0f2fe';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, 0, 0.5);
    ctx.restore();
  }

  private drawInspectPin(
    ctx: CanvasRenderingContext2D,
    pt: ProfileInspectPoint,
    mapRotRad: number
  ): void {
    const p = latLonToWorldPx(pt.lat, pt.lon, this.zoom);
    ctx.save();
    ctx.translate(p.x, p.y);
    ctx.rotate(-mapRotRad);

    // Zunanji sij
    ctx.fillStyle = 'rgba(56, 189, 248, 0.3)';
    ctx.beginPath();
    ctx.arc(0, 0, 18, 0, Math.PI * 2);
    ctx.fill();

    // Jasen cyan krogec
    ctx.fillStyle = '#38bdf8';
    ctx.strokeStyle = '#000000';
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.arc(0, 0, 8, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.arc(0, 0, 3, 0, Math.PI * 2);
    ctx.fill();

    // Oznaka nad točko (razdalja · naklon %)
    const text = `${formatDistanceShort(pt.distMeters)} · ${formatSlNumber(pt.gradePct, 1)} %`;
    ctx.font = '800 11px Inter, sans-serif';
    const tw = ctx.measureText(text).width;
    const bw = tw + 12;
    ctx.fillStyle = 'rgba(6, 14, 24, 0.94)';
    ctx.strokeStyle = '#38bdf8';
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.roundRect(-bw / 2, -32, bw, 20, 10);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = '#e0f2fe';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, 0, -22);
    ctx.restore();
  }
}
