import type {
  ClimbSnapshot,
  GeoPoint,
  GpxRoute,
  RoadGraph,
} from '../types';
import { gradeColor } from '../core/geo';

const TILE_SIZE = 256;

function latLonToWorldPx(lat: number, lon: number, zoom: number): { x: number; y: number } {
  const scale = TILE_SIZE * Math.pow(2, zoom);
  const x = ((lon + 180) / 360) * scale;
  const sinLat = Math.sin((lat * Math.PI) / 180);
  const y =
    (0.5 - Math.log((1 + sinLat) / (1 - sinLat)) / (4 * Math.PI)) * scale;
  return { x, y };
}

function getHighwayWidth(highway: string): number {
  switch (highway) {
    case 'primary':
      return 4.5;
    case 'secondary':
      return 3.8;
    case 'tertiary':
      return 3.2;
    case 'unclassified':
      return 2.6;
    case 'residential':
      return 2.2;
    case 'cycleway':
      return 2.0;
    default:
      return 1.8;
  }
}

export interface MapViewCallbacks {
  onToggleHeadingUp: () => void;
}

/**
 * Visoko-ločljivosten (DPR) Canvas vektorski zemljevid z neobvezno temno podlago.
 * - 100 % offline prijazen: v Načinu C izriše vse prenesene ceste iz IndexedDB.
 * - Aktivna pot je obarvana po težavnosti naklona (zelena / rumena / oranžna / rdeča).
 * - Stranski odcepi v spust so izrisani črtkano oranžno.
 * - Podpira vrtenje v smer vožnje (heading-up) in zoom + / −.
 */
export class MapView {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private resizeObserver: ResizeObserver;
  private zoom = 15.2;
  private headingUp = true;
  private tilesEnabled = true;
  private anchorYRatio = 0.66;

  private tileCache = new Map<string, HTMLImageElement>();
  private tileFailed = new Set<string>();

  private lastSnapshot: ClimbSnapshot | null = null;
  private lastGraph: RoadGraph | null = null;
  private lastGpx: GpxRoute | null = null;
  private smoothHeadingRad: number | null = null;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Map Canvas 2D context ni na voljo.');
    this.ctx = ctx;

    this.resizeObserver = new ResizeObserver(() => {
      this.redraw();
    });
    if (canvas.parentElement) {
      this.resizeObserver.observe(canvas.parentElement);
    }
  }

  destroy(): void {
    this.resizeObserver.disconnect();
  }

  setZoom(zoom: number): void {
    this.zoom = Math.max(12.5, Math.min(17.5, zoom));
    this.redraw();
  }

  zoomIn(): void {
    this.setZoom(this.zoom + 0.6);
  }

  zoomOut(): void {
    this.setZoom(this.zoom - 0.6);
  }

  getZoom(): number {
    return this.zoom;
  }

  setHeadingUp(val: boolean): void {
    this.headingUp = val;
    this.redraw();
  }

  isHeadingUp(): boolean {
    return this.headingUp;
  }

  setTilesEnabled(val: boolean): void {
    this.tilesEnabled = val;
    this.redraw();
  }

  setAnchorYRatio(ratio: number): void {
    this.anchorYRatio = Math.max(0.25, Math.min(0.8, ratio));
    this.redraw();
  }

  update(
    snap: ClimbSnapshot | null,
    graph: RoadGraph | null,
    gpx: GpxRoute | null
  ): void {
    this.lastSnapshot = snap;
    this.lastGraph = graph;
    this.lastGpx = gpx;
    this.redraw();
  }

  private getTile(z: number, x: number, y: number): HTMLImageElement | null {
    const maxTile = 1 << z;
    if (y < 0 || y >= maxTile) return null;
    const wrappedX = ((x % maxTile) + maxTile) % maxTile;
    const key = `${z}/${wrappedX}/${y}`;
    if (this.tileFailed.has(key)) return null;

    const cached = this.tileCache.get(key);
    if (cached) {
      return cached.complete && cached.naturalWidth > 0 ? cached : null;
    }

    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.src = `https://tile.openstreetmap.org/${z}/${wrappedX}/${y}.png`;
    img.onload = () => {
      this.redraw();
    };
    img.onerror = () => {
      this.tileFailed.add(key);
    };
    this.tileCache.set(key, img);

    // Omeji pomnilnik na zadnjih 64 ploščic.
    if (this.tileCache.size > 64) {
      const oldest = this.tileCache.keys().next().value;
      if (oldest) this.tileCache.delete(oldest);
    }
    return null;
  }

  private redraw(): void {
    const parent = this.canvas.parentElement;
    if (!parent) return;

    const width = Math.max(120, Math.floor(parent.clientWidth));
    const height = Math.max(80, Math.floor(parent.clientHeight));
    const dpr = Math.max(1, Math.min(3, window.devicePixelRatio || 1));

    if (this.canvas.width !== width * dpr || this.canvas.height !== height * dpr) {
      this.canvas.width = width * dpr;
      this.canvas.height = height * dpr;
    }

    const ctx = this.ctx;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    // OLED temno ozadje zemljevida
    ctx.fillStyle = '#06080c';
    ctx.fillRect(0, 0, width, height);

    const snap = this.lastSnapshot;
    if (!snap) {
      ctx.fillStyle = '#6b7280';
      ctx.font = '600 13px Inter, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('Čakam na pozicijo za zemljevid…', width / 2, height / 2);
      return;
    }

    // Glajena rotacija v smer vožnje (heading-up).
    const targetRad = this.headingUp ? (-snap.headingDeg * Math.PI) / 180 : 0;
    if (this.smoothHeadingRad === null) {
      this.smoothHeadingRad = targetRad;
    } else {
      let delta = targetRad - this.smoothHeadingRad;
      while (delta > Math.PI) delta -= Math.PI * 2;
      while (delta < -Math.PI) delta += Math.PI * 2;
      this.smoothHeadingRad += delta * 0.28;
    }
    const rotRad = this.headingUp ? this.smoothHeadingRad : 0;

    // Kolesarjeva pozicija je prilagojena postavitvi (da ni nikoli pokrita s spodnjimi karticami).
    const anchorX = width * 0.5;
    const anchorY = this.headingUp ? height * this.anchorYRatio : height * Math.min(0.5, this.anchorYRatio);

    const riderWorld = latLonToWorldPx(snap.lat, snap.lon, this.zoom);

    ctx.save();
    ctx.translate(anchorX, anchorY);
    ctx.rotate(rotRad);
    ctx.translate(-riderWorld.x, -riderWorld.y);

    // 1) Neobvezna temna spletna podlaga (tiho preskoči v offline načinu)
    if (this.tilesEnabled && navigator.onLine) {
      const tileZ = Math.max(12, Math.min(17, Math.round(this.zoom)));
      const tileScale = Math.pow(2, this.zoom - tileZ);
      const drawSize = TILE_SIZE * tileScale;
      const radiusPx = Math.hypot(width, height) * 0.85;

      const minWorldX = riderWorld.x - radiusPx;
      const maxWorldX = riderWorld.x + radiusPx;
      const minWorldY = riderWorld.y - radiusPx;
      const maxWorldY = riderWorld.y + radiusPx;

      const tx0 = Math.floor(minWorldX / drawSize);
      const tx1 = Math.floor(maxWorldX / drawSize);
      const ty0 = Math.floor(minWorldY / drawSize);
      const ty1 = Math.floor(maxWorldY / drawSize);

      ctx.save();
      ctx.globalAlpha = 0.72;
      ctx.filter = 'invert(1) hue-rotate(180deg) brightness(0.74) contrast(0.95) saturate(0.35)';
      for (let tx = tx0; tx <= tx1; tx++) {
        for (let ty = ty0; ty <= ty1; ty++) {
          const img = this.getTile(tileZ, tx, ty);
          if (img) {
            ctx.drawImage(
              img,
              tx * drawSize,
              ty * drawSize,
              drawSize + 0.5,
              drawSize + 0.5
            );
          }
        }
      }
      ctx.filter = 'none';
      ctx.restore();
    } else {
      // Subtilna offline mreža
      const gridStep = 120;
      const radiusPx = Math.hypot(width, height);
      const gx0 = Math.floor((riderWorld.x - radiusPx) / gridStep) * gridStep;
      const gx1 = Math.ceil((riderWorld.x + radiusPx) / gridStep) * gridStep;
      const gy0 = Math.floor((riderWorld.y - radiusPx) / gridStep) * gridStep;
      const gy1 = Math.ceil((riderWorld.y + radiusPx) / gridStep) * gridStep;
      ctx.strokeStyle = 'rgba(255,255,255,0.045)';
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

    // 2) Osnovna cestna mreža (Mode A / Mode C offline graf)
    if (this.lastGraph && (snap.mode === 'test' || snap.mode === 'local')) {
      const viewRadiusPx = Math.hypot(width, height) * 0.9;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';

      const drawnPairs = new Set<string>();
      for (const edge of this.lastGraph.edges.values()) {
        const pairKey = edge.from < edge.to ? `${edge.from}|${edge.to}` : `${edge.to}|${edge.from}`;
        if (drawnPairs.has(pairKey)) continue;
        drawnPairs.add(pairKey);

        const a = this.lastGraph.nodes.get(edge.from);
        const b = this.lastGraph.nodes.get(edge.to);
        if (!a || !b) continue;

        const pa = latLonToWorldPx(a.lat, a.lon, this.zoom);
        const pb = latLonToWorldPx(b.lat, b.lon, this.zoom);

        if (
          Math.abs(pa.x - riderWorld.x) > viewRadiusPx &&
          Math.abs(pb.x - riderWorld.x) > viewRadiusPx
        ) {
          continue;
        }
        if (
          Math.abs(pa.y - riderWorld.y) > viewRadiusPx &&
          Math.abs(pb.y - riderWorld.y) > viewRadiusPx
        ) {
          continue;
        }

        const w = getHighwayWidth(edge.highway);
        ctx.strokeStyle = 'rgba(0,0,0,0.65)';
        ctx.lineWidth = w + 2.5;
        ctx.beginPath();
        ctx.moveTo(pa.x, pa.y);
        ctx.lineTo(pb.x, pb.y);
        ctx.stroke();

        ctx.strokeStyle = snap.mode === 'test' ? '#334155' : '#2a3342';
        ctx.lineWidth = w;
        ctx.beginPath();
        ctx.moveTo(pa.x, pa.y);
        ctx.lineTo(pb.x, pb.y);
        ctx.stroke();
      }
    }

    // 3) Celotna GPX pot v ozadju (če je aktivna)
    if (this.lastGpx && snap.mode === 'gpx' && this.lastGpx.points.length > 1) {
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.35)';
      ctx.lineWidth = 4;
      ctx.beginPath();
      this.lastGpx.points.forEach((pt, idx) => {
        const p = latLonToWorldPx(pt.lat, pt.lon, this.zoom);
        if (idx === 0) ctx.moveTo(p.x, p.y);
        else ctx.lineTo(p.x, p.y);
      });
      ctx.stroke();
    }

    // 4) Alternativni odcepi (npr. izhod v spust črtkano oranžno)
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

      // Diamantna oznaka na začetku odcepa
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

    // 5) Aktivna pot obarvana po težavnosti naklona
    if (snap.routeOverlay.length >= 2) {
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';

      // Črno ogrodje za visoko čitljivost
      ctx.strokeStyle = 'rgba(0, 0, 0, 0.85)';
      ctx.lineWidth = 10;
      ctx.beginPath();
      snap.routeOverlay.forEach((pt, idx) => {
        const p = latLonToWorldPx(pt.lat, pt.lon, this.zoom);
        if (idx === 0) ctx.moveTo(p.x, p.y);
        else ctx.lineTo(p.x, p.y);
      });
      ctx.stroke();

      // Barvni segmenti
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

    // 6) Oznaka vrha klanca (zastavica), če je na voljo
    if (snap.summitPoint) {
      this.drawSummitMarker(ctx, snap.summitPoint, rotRad);
    }

    ctx.restore();

    // 7) Kolesarjeva pozicija (vedno usmerjena glede na heading-up / sever)
    const riderAngle = this.headingUp ? 0 : (snap.headingDeg * Math.PI) / 180;
    const riderColor = snap.currentGradePct >= 0 ? gradeColor(snap.currentGradePct) : '#38bdf8';

    ctx.save();
    ctx.translate(anchorX, anchorY);
    ctx.rotate(riderAngle);

    // Subtilen sij okoli kolesarja
    const halo = ctx.createRadialGradient(0, 0, 4, 0, 0, 26);
    halo.addColorStop(0, `${riderColor}88`);
    halo.addColorStop(1, `${riderColor}00`);
    ctx.fillStyle = halo;
    ctx.beginPath();
    ctx.arc(0, 0, 26, 0, Math.PI * 2);
    ctx.fill();

    // Ostra puščica smeri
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
  }

  private drawSummitMarker(
    ctx: CanvasRenderingContext2D,
    summit: GeoPoint,
    mapRotRad: number
  ): void {
    const p = latLonToWorldPx(summit.lat, summit.lon, this.zoom);
    ctx.save();
    ctx.translate(p.x, p.y);
    // Zadrži zastavico pokonci ne glede na vrtenje zemljevida.
    ctx.rotate(-mapRotRad);

    ctx.fillStyle = '#ef4444';
    ctx.strokeStyle = '#000000';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(0, 0, 9, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = '#ffffff';
    ctx.font = '800 11px Inter, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('V', 0, 0.5);
    ctx.restore();
  }
}
