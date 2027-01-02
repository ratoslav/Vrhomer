import type { JunctionMarker, ProfileSample } from '../types';
import { formatDistanceShort, formatSlNumber, gradeColor } from '../core/geo';

/**
 * Visoko-ločljivosten (DPR <= 2 za varčevanje z baterijo) Canvas graf višinskega profila
 * s prilagodljivim razponom (0,5 km / 1,0 km / 1,5 km / 3,0 km / Cel klanec)
 * in podporo za 2-prstni pinch-zoom neposredno na grafu.
 */
export class ElevationChart {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private resizeObserver: ResizeObserver;
  private lastProfile: ProfileSample[] = [];
  private lastMarkers: JunctionMarker[] = [];
  private lastRangeMeters = 1500;

  private activePointers = new Map<number, { x: number; y: number }>();
  private pinchStartDist = 0;
  private onPinchZoom?: (direction: 'in' | 'out') => void;

  constructor(
    canvas: HTMLCanvasElement,
    onPinchZoom?: (direction: 'in' | 'out') => void
  ) {
    this.canvas = canvas;
    this.onPinchZoom = onPinchZoom;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D context ni na voljo.');
    this.ctx = ctx;

    this.resizeObserver = new ResizeObserver(() => {
      this.render(this.lastProfile, this.lastMarkers, this.lastRangeMeters);
    });
    if (canvas.parentElement) {
      this.resizeObserver.observe(canvas.parentElement);
    }

    this.bindPinch();
  }

  destroy(): void {
    this.resizeObserver.disconnect();
  }

  private bindPinch(): void {
    const el = this.canvas;
    el.style.touchAction = 'none';

    el.addEventListener('pointerdown', (e) => {
      this.activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (this.activePointers.size === 2) {
        const pts = Array.from(this.activePointers.values());
        this.pinchStartDist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
      }
    });

    el.addEventListener('pointermove', (e) => {
      if (!this.activePointers.has(e.pointerId)) return;
      this.activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (this.activePointers.size === 2 && this.pinchStartDist > 15) {
        const pts = Array.from(this.activePointers.values());
        const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
        const ratio = dist / this.pinchStartDist;
        if (ratio > 1.28) {
          this.pinchStartDist = dist;
          this.onPinchZoom?.('in');
        } else if (ratio < 0.78) {
          this.pinchStartDist = dist;
          this.onPinchZoom?.('out');
        }
      }
    });

    const end = (e: PointerEvent) => {
      this.activePointers.delete(e.pointerId);
      if (this.activePointers.size < 2) this.pinchStartDist = 0;
    };
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
  }

  render(
    profile: ProfileSample[],
    markers: JunctionMarker[],
    rangeMeters = 1500
  ): void {
    this.lastProfile = profile;
    this.lastMarkers = markers;
    this.lastRangeMeters = Math.max(300, rangeMeters);

    const parent = this.canvas.parentElement;
    if (!parent) return;

    const width = Math.max(160, Math.floor(parent.clientWidth));
    const height = Math.max(46, Math.floor(parent.clientHeight));
    const compact = height < 95;
    // Omeji DPR na 2 -> enako ostro na telefonu, 2,25x manj GPU pikslov za daljšo baterijo.
    const dpr = Math.max(1, Math.min(2, window.devicePixelRatio || 1));

    if (this.canvas.width !== width * dpr || this.canvas.height !== height * dpr) {
      this.canvas.width = width * dpr;
      this.canvas.height = height * dpr;
    }

    const ctx = this.ctx;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    ctx.fillStyle = '#050608';
    ctx.fillRect(0, 0, width, height);

    const padLeft = compact ? 12 : 22;
    const padRight = compact ? 10 : 14;
    const padTop = compact ? 8 : 26;
    const padBottom = compact ? 6 : 26;
    const plotW = width - padLeft - padRight;
    const plotH = height - padTop - padBottom;
    const maxRange = this.lastRangeMeters;

    if (profile.length < 2) {
      ctx.fillStyle = '#6b7280';
      ctx.font = '600 13px Inter, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('Čakam na podatke profila…', width / 2, height / 2);
      return;
    }

    let minEle = Infinity;
    let maxEle = -Infinity;
    for (const s of profile) {
      if (s.ele < minEle) minEle = s.ele;
      if (s.ele > maxEle) maxEle = s.ele;
    }
    const rawSpan = maxEle - minEle;
    const targetSpan = Math.max(36, rawSpan * 1.28);
    const midEle = (minEle + maxEle) * 0.5;
    const yMin = midEle - targetSpan * 0.52;
    const yMax = midEle + targetSpan * 0.48;

    const toX = (dist: number) =>
      padLeft + (Math.min(maxRange, dist) / maxRange) * plotW;
    const toY = (ele: number) =>
      padTop + (1 - (ele - yMin) / (yMax - yMin)) * plotH;

    // Subtilna mreža razdalje (3 enakomerne delitve glede na izbran zoom profila)
    ctx.strokeStyle = 'rgba(255,255,255,0.08)';
    ctx.lineWidth = 1;
    ctx.setLineDash([3, 5]);
    const tickFractions = [0, 1 / 3, 2 / 3, 1];
    for (const frac of tickFractions) {
      const x = toX(maxRange * frac);
      ctx.beginPath();
      ctx.moveTo(x, padTop);
      ctx.lineTo(x, padTop + plotH);
      ctx.stroke();
    }
    ctx.setLineDash([]);

    const baseY = padTop + plotH;
    for (let i = 0; i < profile.length - 1; i++) {
      const a = profile[i];
      const b = profile[i + 1];
      const x0 = toX(a.distMeters);
      const y0 = toY(a.ele);
      const x1 = toX(b.distMeters);
      const y1 = toY(b.ele);
      const segGrade = (a.gradePct + b.gradePct) * 0.5;
      const color = gradeColor(segGrade);

      const grad = ctx.createLinearGradient(0, Math.min(y0, y1), 0, baseY);
      grad.addColorStop(0, `${color}cc`);
      grad.addColorStop(0.65, `${color}55`);
      grad.addColorStop(1, `${color}10`);

      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.moveTo(x0, baseY);
      ctx.lineTo(x0, y0);
      ctx.lineTo(x1 + 0.6, y1);
      ctx.lineTo(x1 + 0.6, baseY);
      ctx.closePath();
      ctx.fill();
    }

    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 2.6;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.beginPath();
    profile.forEach((p, idx) => {
      const x = toX(p.distMeters);
      const y = toY(p.ele);
      if (idx === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();

    // Oznake prihajajočih odcepov na profilu
    let lastPillRight = -Infinity;
    for (const marker of markers) {
      if (marker.distMeters < 0 || marker.distMeters > maxRange) continue;
      const x = toX(marker.distMeters);

      let eleAtMarker = profile[0].ele;
      for (let i = 0; i < profile.length - 1; i++) {
        if (
          profile[i].distMeters <= marker.distMeters &&
          profile[i + 1].distMeters >= marker.distMeters
        ) {
          const span = Math.max(1e-6, profile[i + 1].distMeters - profile[i].distMeters);
          const t = (marker.distMeters - profile[i].distMeters) / span;
          eleAtMarker = profile[i].ele + (profile[i + 1].ele - profile[i].ele) * t;
          break;
        }
      }
      const y = toY(eleAtMarker);

      ctx.strokeStyle = marker.isDescentExit ? '#fb923c' : '#38bdf8';
      ctx.lineWidth = 2;
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.moveTo(x, padTop - 4);
      ctx.lineTo(x, baseY);
      ctx.stroke();
      ctx.setLineDash([]);

      ctx.fillStyle = marker.isDescentExit ? '#f97316' : '#38bdf8';
      ctx.beginPath();
      ctx.moveTo(x, y - 6);
      ctx.lineTo(x + 6, y);
      ctx.lineTo(x, y + 6);
      ctx.lineTo(x - 6, y);
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = '#000000';
      ctx.lineWidth = 1.5;
      ctx.stroke();

      if (!compact) {
        const shortLabel = marker.isDescentExit ? 'ODCEP ↓' : 'ODCEP';
        ctx.font = '800 10px Inter, sans-serif';
        const tw = ctx.measureText(shortLabel).width;
        const bw = tw + 10;
        const bx = Math.max(padLeft + 4, Math.min(width - padRight - bw, x - bw / 2));
        if (bx >= lastPillRight + 6) {
          ctx.fillStyle = marker.isDescentExit
            ? 'rgba(249,115,22,0.92)'
            : 'rgba(56,189,248,0.92)';
          ctx.beginPath();
          ctx.roundRect(bx, 4, bw, 16, 8);
          ctx.fill();
          ctx.fillStyle = '#000000';
          ctx.textAlign = 'left';
          ctx.fillText(shortLabel, bx + 5, 15.5);
          lastPillRight = bx + bw;
        }
      }
    }

    // Trenutna pozicija levo na krivulji
    const currX = toX(0);
    const currY = toY(profile[0].ele);
    const currColor = gradeColor(profile[0].gradePct);

    ctx.strokeStyle = 'rgba(255,255,255,0.6)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(currX, padTop - 2);
    ctx.lineTo(currX, baseY);
    ctx.stroke();

    ctx.fillStyle = currColor;
    ctx.beginPath();
    ctx.arc(currX, currY, compact ? 6 : 9, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.arc(currX, currY, compact ? 3 : 4.5, 0, Math.PI * 2);
    ctx.fill();

    if (!compact) {
      ctx.fillStyle = '#9ca3af';
      ctx.font = '700 11px Inter, sans-serif';
      const fmtTick = (meters: number) =>
        meters === 0
          ? '0 m'
          : meters >= 1000
            ? `${formatSlNumber(meters / 1000, 1)} km`
            : formatDistanceShort(meters);

      ctx.textAlign = 'left';
      ctx.fillText(fmtTick(0), toX(0) - 2, height - 8);
      ctx.textAlign = 'center';
      ctx.fillText(fmtTick(maxRange / 3), toX(maxRange / 3), height - 8);
      ctx.fillText(fmtTick((maxRange * 2) / 3), toX((maxRange * 2) / 3), height - 8);
      ctx.textAlign = 'right';
      ctx.fillText(fmtTick(maxRange), toX(maxRange), height - 8);

      ctx.fillStyle = 'rgba(255,255,255,0.68)';
      ctx.font = '700 10px Inter, sans-serif';
      ctx.textAlign = 'right';
      ctx.fillText(`${Math.round(maxEle)} m`, width - padRight - 2, padTop + 10);
      ctx.fillText(`${Math.round(minEle)} m`, width - padRight - 2, baseY - 5);

      ctx.font = '700 10px Inter, sans-serif';
      ctx.textAlign = 'left';
      const currEleLabel = `${formatSlNumber(profile[0].ele, 0)} m`;
      const eleLabelY = currY < padTop + 26 ? currY + 20 : currY - 16;
      ctx.lineWidth = 3;
      ctx.strokeStyle = 'rgba(5, 6, 8, 0.9)';
      ctx.strokeText(currEleLabel, currX + 10, eleLabelY);
      ctx.fillStyle = '#ffffff';
      ctx.fillText(currEleLabel, currX + 10, eleLabelY);
    }
  }
}
