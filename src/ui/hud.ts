import type {
  ActivePanel,
  ClimbSnapshot,
  DataMode,
  GpxRoute,
  HeartRateState,
  InputSource,
  MapLayout,
  NavInstruction,
  NavTurnType,
  RoadGraph,
} from '../types';
import {
  formatDistanceKm,
  formatDistanceShort,
  formatSlNumber,
  gradeColor,
  gradeGlow,
} from '../core/geo';
import { ElevationChart } from './elevationChart';
import { MapView } from './mapView';

export interface HudCallbacks {
  onTabSelect: (panel: ActivePanel) => void;
  onBranchSelect: (nodeId: string, edgeId: string) => void;
  onQuickTogglePlay: () => void;
  onQuickNextClimb: () => void;
  onCycleMapLayout: () => void;
  onToggleHeadingUp: () => void;
}

const MAP_LAYOUT_LABELS: Record<MapLayout, string> = {
  off: 'Brez',
  top: 'Zgoraj',
  split: 'Večji',
  full: 'Cel',
};

function navArrowSvg(type: NavTurnType): string {
  switch (type) {
    case 'left':
      return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"><path d="M16 20v-8a4 4 0 0 0-4-4H5"/><polyline points="9 4 5 8 9 12"/></svg>`;
    case 'slight-left':
      return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"><path d="M15 20v-6L7 6"/><polyline points="7 12 7 6 13 6"/></svg>`;
    case 'sharp-left':
      return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"><path d="M17 20V6L6 15"/><polyline points="6 9 6 15 12 15"/></svg>`;
    case 'right':
      return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"><path d="M8 20v-8a4 4 0 0 1 4-4h7"/><polyline points="15 4 19 8 15 12"/></svg>`;
    case 'slight-right':
      return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 20v-6l8-8"/><polyline points="11 6 17 6 17 12"/></svg>`;
    case 'sharp-right':
      return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"><path d="M7 20V6l11 9"/><polyline points="18 9 18 15 12 15"/></svg>`;
    case 'summit':
      return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M5 21V4"/><path d="M5 4l12 4-12 4"/></svg>`;
    default:
      return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20V5"/><polyline points="7 10 12 5 17 10"/></svg>`;
  }
}

export class HudView {
  private root: HTMLElement;
  private chart: ElevationChart;
  private mapView: MapView;
  private callbacks: HudCallbacks;

  private els: {
    shell: HTMLElement;
    sourcePill: HTMLElement;
    modePill: HTMLElement;
    offRoutePill: HTMLElement;
    mapCycleBtn: HTMLButtonElement;
    wakeIndicator: HTMLElement;
    navBanner: HTMLElement;
    navArrow: HTMLElement;
    navDist: HTMLElement;
    navTitle: HTMLElement;
    navSub: HTMLElement;
    mapSection: HTMLElement;
    mapHeadingBtn: HTMLButtonElement;
    speedVal: HTMLElement;
    hrVal: HTMLElement;
    hrDot: HTMLElement;
    hrZoneLabel: HTMLElement;
    hrZoneFill: HTMLElement;
    hrSimTag: HTMLElement;
    heroGlow: HTMLElement;
    heroStatus: HTMLElement;
    gradeVal: HTMLElement;
    remDistVal: HTMLElement;
    remGainVal: HTMLElement;
    contextCard: HTMLElement;
    quickSimBar: HTMLElement;
    quickPlayBtn: HTMLButtonElement;
    quickSimMeta: HTMLElement;
    drawerBackdrop: HTMLElement;
    drawer: HTMLElement;
    tabBtns: NodeListOf<HTMLButtonElement>;
  };

  private lastJunctionKey = '';
  private lastNavKey = '';

  constructor(root: HTMLElement, callbacks: HudCallbacks) {
    this.root = root;
    this.callbacks = callbacks;

    this.root.innerHTML = `
      <div class="app-shell map-off" id="app-shell">
        <!-- Zemljevid (pozicioniranje ureja CSS glede na map-off / map-top / map-split / map-full) -->
        <section class="map-section" id="map-section" aria-label="Zemljevid poti">
          <canvas id="map-canvas" class="map-canvas"></canvas>
          <div class="map-controls">
            <button class="map-ctrl-btn" id="map-zoom-in" type="button" aria-label="Približaj">+</button>
            <button class="map-ctrl-btn" id="map-zoom-out" type="button" aria-label="Oddalji">−</button>
            <button class="map-ctrl-btn heading-btn" id="map-heading-btn" type="button" aria-label="Način vrtenja zemljevida">▲</button>
          </div>
        </section>

        <!-- Zgornja status vrstica -->
        <div class="status-strip">
          <div class="status-pills">
            <span class="pill mode-sim" id="pill-source"><span class="pill-dot"></span><span>SIM</span></span>
            <span class="pill" id="pill-mode">TESTNI KLANEC</span>
            <span class="pill warn" id="pill-offroute" hidden>IZVEN TRASE</span>
          </div>
          <div class="status-right">
            <button class="map-cycle-btn" id="map-cycle-btn" type="button" title="Preklopi postavitev zemljevida">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polygon points="1 6 1 22 8 18 16 22 23 18 23 2 16 6 8 2 1 6"/><line x1="8" y1="2" x2="8" y2="18"/><line x1="16" y1="6" x2="16" y2="22"/></svg>
              <span id="map-cycle-label">Brez</span>
            </button>
            <span class="wake-indicator" id="wake-indicator" title="Wake Lock">☀ BUDEN</span>
          </div>
        </div>

        <!-- Navigacijska kartica (naslednji zavoj + razdalja) -->
        <div class="nav-banner" id="nav-banner" hidden>
          <div class="nav-arrow" id="nav-arrow"></div>
          <div class="nav-text">
            <div class="nav-primary">
              <span class="nav-dist tabular" id="nav-dist">0 m</span>
              <span class="nav-title" id="nav-title">Naravnost</span>
            </div>
            <div class="nav-sub" id="nav-sub"></div>
          </div>
        </div>

        <!-- Podatkovni panel (v map-full lebdi spodaj kot prosojna OLED kartica) -->
        <div class="hud-data-stack" id="hud-data-stack">
          <header class="top-metrics">
            <div class="metric-block">
              <div class="metric-label-row">Hitrost</div>
              <div class="metric-value-row">
                <span class="metric-big tabular" id="val-speed">0,0</span>
                <span class="metric-unit">km/h</span>
              </div>
            </div>

            <div class="metric-block right">
              <div class="metric-label-row">
                <span class="hr-dot" id="hr-dot"></span>
                <span id="hr-zone-label">Z2 Aerobno</span>
                <span class="hr-sim-tag" id="hr-sim-tag">SIM</span>
              </div>
              <div class="metric-value-row">
                <span class="metric-big tabular" id="val-hr">--</span>
                <span class="metric-unit">BPM</span>
              </div>
              <div class="hr-zone-bar">
                <div class="hr-zone-fill" id="hr-zone-fill" style="width:0%"></div>
              </div>
            </div>
          </header>

          <section class="hero-cockpit">
            <div class="hero-glow" id="hero-glow"></div>
            <div class="hero-grade-col">
              <div class="hero-eyebrow" id="hero-status">Naklon</div>
              <div class="hero-grade-row">
                <span class="hero-grade-value tabular" id="val-grade">0,0</span>
                <span class="hero-grade-unit">%</span>
              </div>
            </div>

            <div class="hero-summit-col">
              <div class="summit-stat">
                <div class="summit-label">Do vrha</div>
                <div class="summit-value-row">
                  <span class="summit-value tabular" id="val-rem-dist">0,00</span>
                  <span class="summit-unit">km</span>
                </div>
              </div>
              <div class="summit-stat">
                <div class="summit-label">Višinci</div>
                <div class="summit-value-row">
                  <span class="summit-value tabular" id="val-rem-gain">+0</span>
                  <span class="summit-unit">m</span>
                </div>
              </div>
            </div>
          </section>

          <section class="chart-section">
            <div class="chart-header">
              <span>Profil naslednjih 1,5 km</span>
              <div class="chart-legend">
                <span class="legend-chip"><span class="legend-swatch" style="background:#22c55e"></span>&lt;4%</span>
                <span class="legend-chip"><span class="legend-swatch" style="background:#eab308"></span>4–7%</span>
                <span class="legend-chip"><span class="legend-swatch" style="background:#f97316"></span>7–10%</span>
                <span class="legend-chip"><span class="legend-swatch" style="background:#ef4444"></span>&gt;10%</span>
              </div>
            </div>
            <div class="chart-canvas-wrap">
              <canvas id="elevation-canvas" class="chart-canvas"></canvas>
            </div>
          </section>

          <section class="context-card" id="context-card"></section>

          <div class="quick-sim-bar" id="quick-sim-bar">
            <button class="quick-sim-btn primary" id="quick-play-btn" type="button">▶ Predvajaj</button>
            <span class="quick-sim-meta tabular" id="quick-sim-meta">0,00 / 0,00 km</span>
            <button class="quick-sim-btn" id="quick-next-climb-btn" type="button">⏭ Klanec</button>
          </div>
        </div>

        <nav class="toolbar" aria-label="Glavna orodna vrstica">
          <button class="tab-btn active" data-panel="ride" type="button">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 17l6-6 4 4 8-8"/><path d="M17 7h4v4"/></svg>
            <span>Vožnja</span>
          </button>
          <button class="tab-btn" data-panel="route" type="button">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="19" r="3"/><path d="M9 19h8.5a3.5 3.5 0 0 0 0-7h-11a3.5 3.5 0 0 1 0-7H15"/><path d="M12 2l3 3-3 3"/></svg>
            <span>Cilj / Pot</span>
          </button>
          <button class="tab-btn" data-panel="gpx" type="button">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/><path d="M12 18v-6"/><path d="M9 15l3-3 3 3"/></svg>
            <span>GPX</span>
          </button>
          <button class="tab-btn" data-panel="download" type="button">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
            <span>Okolica</span>
          </button>
          <button class="tab-btn" data-panel="sim" type="button">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09c-.66 0-1.25.4-1.51 1z"/></svg>
            <span>Sim</span>
          </button>
        </nav>

        <div class="drawer-backdrop" id="drawer-backdrop"></div>
        <aside class="drawer" id="drawer" aria-hidden="true"></aside>
        <div class="toast" id="toast"></div>
      </div>
    `;

    const eleCanvas = this.root.querySelector<HTMLCanvasElement>('#elevation-canvas')!;
    this.chart = new ElevationChart(eleCanvas);

    const mapCanvas = this.root.querySelector<HTMLCanvasElement>('#map-canvas')!;
    this.mapView = new MapView(mapCanvas);

    this.els = {
      shell: this.root.querySelector('#app-shell')!,
      sourcePill: this.root.querySelector('#pill-source')!,
      modePill: this.root.querySelector('#pill-mode')!,
      offRoutePill: this.root.querySelector('#pill-offroute')!,
      mapCycleBtn: this.root.querySelector('#map-cycle-btn')!,
      wakeIndicator: this.root.querySelector('#wake-indicator')!,
      navBanner: this.root.querySelector('#nav-banner')!,
      navArrow: this.root.querySelector('#nav-arrow')!,
      navDist: this.root.querySelector('#nav-dist')!,
      navTitle: this.root.querySelector('#nav-title')!,
      navSub: this.root.querySelector('#nav-sub')!,
      mapSection: this.root.querySelector('#map-section')!,
      mapHeadingBtn: this.root.querySelector('#map-heading-btn')!,
      speedVal: this.root.querySelector('#val-speed')!,
      hrVal: this.root.querySelector('#val-hr')!,
      hrDot: this.root.querySelector('#hr-dot')!,
      hrZoneLabel: this.root.querySelector('#hr-zone-label')!,
      hrZoneFill: this.root.querySelector('#hr-zone-fill')!,
      hrSimTag: this.root.querySelector('#hr-sim-tag')!,
      heroGlow: this.root.querySelector('#hero-glow')!,
      heroStatus: this.root.querySelector('#hero-status')!,
      gradeVal: this.root.querySelector('#val-grade')!,
      remDistVal: this.root.querySelector('#val-rem-dist')!,
      remGainVal: this.root.querySelector('#val-rem-gain')!,
      contextCard: this.root.querySelector('#context-card')!,
      quickSimBar: this.root.querySelector('#quick-sim-bar')!,
      quickPlayBtn: this.root.querySelector('#quick-play-btn')!,
      quickSimMeta: this.root.querySelector('#quick-sim-meta')!,
      drawerBackdrop: this.root.querySelector('#drawer-backdrop')!,
      drawer: this.root.querySelector('#drawer')!,
      tabBtns: this.root.querySelectorAll('.tab-btn'),
    };

    this.els.tabBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        const panel = btn.dataset.panel as ActivePanel;
        this.callbacks.onTabSelect(panel);
      });
    });

    this.els.drawerBackdrop.addEventListener('click', () => {
      this.callbacks.onTabSelect('ride');
    });

    this.els.quickPlayBtn.addEventListener('click', () => {
      this.callbacks.onQuickTogglePlay();
    });

    this.root
      .querySelector<HTMLButtonElement>('#quick-next-climb-btn')
      ?.addEventListener('click', () => {
        this.callbacks.onQuickNextClimb();
      });

    this.els.mapCycleBtn.addEventListener('click', () => {
      this.callbacks.onCycleMapLayout();
    });

    this.root
      .querySelector<HTMLButtonElement>('#map-zoom-in')
      ?.addEventListener('click', () => this.mapView.zoomIn());
    this.root
      .querySelector<HTMLButtonElement>('#map-zoom-out')
      ?.addEventListener('click', () => this.mapView.zoomOut());
    this.els.mapHeadingBtn.addEventListener('click', () => {
      this.callbacks.onToggleHeadingUp();
    });
  }

  getDrawerElement(): HTMLElement {
    return this.els.drawer;
  }

  setMapLayout(layout: MapLayout): void {
    this.els.shell.classList.remove('map-off', 'map-top', 'map-split', 'map-full');
    this.els.shell.classList.add(`map-${layout}`);
    this.mapView.setAnchorYRatio(layout === 'full' ? 0.50 : 0.68);
    const label = this.root.querySelector('#map-cycle-label');
    if (label) label.textContent = MAP_LAYOUT_LABELS[layout];
    this.els.mapCycleBtn.classList.toggle('active', layout !== 'off');
  }

  setMapOptions(headingUp: boolean, tilesEnabled: boolean): void {
    this.mapView.setHeadingUp(headingUp);
    this.mapView.setTilesEnabled(tilesEnabled);
    this.els.mapHeadingBtn.textContent = headingUp ? '▲' : 'N';
    this.els.mapHeadingBtn.title = headingUp
      ? 'Smer vožnje (klikni za Sever zgoraj)'
      : 'Sever zgoraj (klikni za Smer vožnje)';
  }

  setActivePanel(panel: ActivePanel): void {
    this.els.tabBtns.forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.panel === panel);
    });
    const isOpen = panel !== 'ride';
    this.els.drawer.classList.toggle('open', isOpen);
    this.els.drawer.setAttribute('aria-hidden', isOpen ? 'false' : 'true');
    this.els.drawerBackdrop.classList.toggle('open', isOpen);
  }

  setWakeLockStatus(active: boolean, supported: boolean): void {
    this.els.wakeIndicator.classList.toggle('active', active);
    this.els.wakeIndicator.textContent = !supported
      ? 'ZASLON'
      : active
        ? '☀ BUDEN'
        : '☾ ZASLON';
  }

  showToast(message: string): void {
    const toast = this.root.querySelector<HTMLElement>('#toast');
    if (!toast) return;
    toast.textContent = message;
    toast.classList.add('show');
    window.clearTimeout((toast as unknown as { _t?: number })._t);
    (toast as unknown as { _t?: number })._t = window.setTimeout(() => {
      toast.classList.remove('show');
    }, 2200);
  }

  update(
    snap: ClimbSnapshot | null,
    hr: HeartRateState,
    opts: {
      mode: DataMode;
      inputSource: InputSource;
      isPlaying: boolean;
      simMultiplier: number;
      routeLabel: string;
      maxHr: number;
      mapLayout: MapLayout;
      navEnabled: boolean;
      activeGraph: RoadGraph | null;
      activeGpx: GpxRoute | null;
    }
  ): void {
    // Status oznake
    this.els.sourcePill.className = `pill ${opts.inputSource === 'sim' ? 'mode-sim' : 'mode-gps'}`;
    this.els.sourcePill.innerHTML = `<span class="pill-dot"></span><span>${
      opts.inputSource === 'sim' ? `SIM ${opts.simMultiplier}×` : 'GPS'
    }</span>`;
    this.els.modePill.textContent = opts.routeLabel.toUpperCase();
    this.els.offRoutePill.hidden = !(snap?.offRoute && opts.inputSource === 'gps');

    // Navigacijska pasica (naslednji zavoj + razdalja)
    this.renderNavBanner(snap?.nextTurn ?? null, opts.navEnabled);

    // Zemljevid (posodobi samo ko je viden)
    if (opts.mapLayout !== 'off') {
      this.mapView.update(snap, opts.activeGraph, opts.activeGpx);
    }

    // Hitrost
    this.els.speedVal.textContent = formatSlNumber(snap?.speedKmh ?? 0, 1);

    // Srčni utrip
    this.els.hrVal.textContent = hr.bpm > 0 ? String(hr.bpm) : '--';
    this.els.hrDot.style.backgroundColor = hr.zoneColor;
    this.els.hrZoneLabel.textContent = hr.bpm > 0 ? hr.zoneLabel : 'Brez HR';
    this.els.hrZoneLabel.style.color = hr.bpm > 0 ? hr.zoneColor : '#9ca3af';
    this.els.hrSimTag.textContent = hr.connected ? 'BLE' : hr.simulated ? 'SIM' : '';
    const hrPct =
      hr.bpm > 0 ? Math.min(100, Math.max(8, ((hr.bpm - 70) / (opts.maxHr - 70)) * 100)) : 0;
    this.els.hrZoneFill.style.width = `${hrPct}%`;
    this.els.hrZoneFill.style.backgroundColor = hr.zoneColor;

    // Osrednji Climb Cockpit
    const grade = snap?.currentGradePct ?? 0;
    const gColor = grade >= 0 ? gradeColor(grade) : '#38bdf8';
    this.els.gradeVal.textContent = formatSlNumber(grade, 1);
    this.els.gradeVal.style.color = gColor;
    this.els.heroGlow.style.background =
      grade >= 0 ? gradeGlow(grade) : 'rgba(56, 189, 248, 0.2)';

    const statusLabel =
      snap?.status === 'climb'
        ? 'VZPON · NAKLON'
        : snap?.status === 'descent'
          ? 'SPUST · NAKLON'
          : 'RAVNINA · NAKLON';
    this.els.heroStatus.textContent = statusLabel;

    this.els.remDistVal.textContent = formatDistanceKm(snap?.remainingDistMeters ?? 0);
    this.els.remGainVal.textContent = `+${Math.round(snap?.remainingGainMeters ?? 0)}`;

    // 1,5 km višinski graf
    this.chart.render(snap?.profile ?? [], snap?.junctionMarkers ?? []);

    // Kontekstna spodnja kartica
    this.renderContextCard(snap, opts.inputSource);

    // Hitra simulacijska vrstica na zaslonu Vožnja
    this.els.quickSimBar.classList.toggle('hidden', opts.inputSource !== 'sim');
    this.els.quickPlayBtn.textContent = opts.isPlaying ? '⏸ Pavza' : '▶ Predvajaj';
    this.els.quickPlayBtn.classList.toggle('playing', opts.isPlaying);
    this.els.quickSimMeta.textContent = `${formatDistanceKm(
      snap?.progressDistMeters ?? 0
    )} / ${formatDistanceKm(snap?.totalRouteDistMeters ?? 0)} km`;
  }

  private renderNavBanner(nav: NavInstruction | null, enabled: boolean): void {
    if (!enabled || !nav) {
      this.els.navBanner.hidden = true;
      return;
    }

    const distRounded = Math.round(nav.distanceMeters / 10) * 10;
    const key = `${nav.type}|${distRounded}|${nav.title}|${nav.subtitle ?? ''}|${nav.isDescentExit ? 1 : 0}`;
    this.els.navBanner.hidden = false;
    if (this.lastNavKey === key) return;
    this.lastNavKey = key;

    this.els.navBanner.classList.toggle('descent', Boolean(nav.isDescentExit));
    this.els.navBanner.classList.toggle('summit', nav.type === 'summit');
    this.els.navBanner.classList.toggle(
      'urgent',
      nav.distanceMeters <= 200 && nav.type !== 'straight'
    );
    this.els.navArrow.innerHTML = navArrowSvg(nav.type);
    this.els.navDist.textContent = formatDistanceShort(nav.distanceMeters);
    this.els.navTitle.textContent = nav.title;
    this.els.navSub.textContent = nav.subtitle ?? '';
    this.els.navSub.hidden = !nav.subtitle;
  }

  private renderContextCard(snap: ClimbSnapshot | null, source: InputSource): void {
    const card = this.els.contextCard;
    if (!snap) {
      if (this.lastJunctionKey !== 'empty') {
        this.lastJunctionKey = 'empty';
        card.className = 'context-card';
        card.innerHTML = `<div class="context-main-text">Pripravljeno na vožnjo</div><div class="context-sub-text">Zaženite simulator ali vklopite GPS sledenje.</div>`;
      }
      return;
    }

    // Načini A in C: pametni odcep
    if ((snap.mode === 'test' || snap.mode === 'local') && snap.upcomingJunction) {
      const j = snap.upcomingJunction;
      const alt = j.altOptions[0];
      const key = `j:${j.nodeId}:${j.mainOption.edgeId}:${alt?.edgeId ?? ''}:${Math.round(j.distanceMeters / 10)}:${source}`;
      if (this.lastJunctionKey === key) return;
      this.lastJunctionKey = key;

      card.className = `context-card${alt?.isDescent ? ' junction-alert' : ''}`;
      const mainSummary = j.mainOption.isDescent
        ? `${j.mainOption.label}: ${j.mainOption.summary}`
        : `${j.mainOption.label}: do vrha ${formatDistanceShort(
            j.mainOption.remainingDistMeters
          )} (+${Math.round(j.mainOption.remainingGainMeters)} m)`;

      const dirArrow = (dir: 'straight' | 'left' | 'right') =>
        dir === 'left' ? '↰' : dir === 'right' ? '↱' : '↑';

      const buttonsHtml =
        source === 'sim' && alt
          ? `
            <div class="context-actions">
              <button class="branch-btn ${j.mainOption.isSelected ? 'selected' : ''}" data-node="${j.nodeId}" data-edge="${j.mainOption.edgeId}" type="button">
                ${dirArrow(j.mainOption.turnDirection)} ${j.mainOption.label}
              </button>
              <button class="branch-btn ${alt.isDescent ? 'descent-opt' : ''} ${alt.isSelected ? 'selected' : ''}" data-node="${j.nodeId}" data-edge="${alt.edgeId}" type="button">
                ${dirArrow(alt.turnDirection)} ${alt.isDescent ? 'Zavij dol' : alt.label}
              </button>
            </div>`
          : '';

      card.innerHTML = `
        <div class="context-top">
          <div>
            <div class="context-main-text">${mainSummary}</div>
            <div class="${alt?.isDescent ? 'context-warning-text' : 'context-sub-text'}">${j.warningText}</div>
          </div>
          <span class="context-badge tabular">${formatDistanceShort(j.distanceMeters)}</span>
        </div>
        ${buttonsHtml}
      `;

      card.querySelectorAll<HTMLButtonElement>('.branch-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
          const nodeId = btn.dataset.node;
          const edgeId = btn.dataset.edge;
          if (nodeId && edgeId) {
            this.callbacks.onBranchSelect(nodeId, edgeId);
          }
        });
      });
      return;
    }

    // Način B: GPX klanec indeks (npr. Klanec 2/5)
    if (snap.mode === 'gpx') {
      const key = `gpx:${snap.activeClimbIndex}:${snap.totalClimbs}:${snap.climbName}`;
      if (this.lastJunctionKey === key) return;
      this.lastJunctionKey = key;

      card.className = 'context-card';
      const badge =
        snap.activeClimbIndex > 0
          ? `Klanec ${snap.activeClimbIndex}/${snap.totalClimbs}`
          : snap.totalClimbs > 0
            ? snap.totalClimbs % 100 === 1
              ? `${snap.totalClimbs} klanec`
              : snap.totalClimbs % 100 === 2
                ? `${snap.totalClimbs} klanca`
                : snap.totalClimbs % 100 === 3 || snap.totalClimbs % 100 === 4
                  ? `${snap.totalClimbs} klanci`
                  : `${snap.totalClimbs} klancev`
            : 'Brez klancev';
      card.innerHTML = `
        <div class="context-top">
          <div>
            <div class="context-main-text">${snap.climbName}</div>
            <div class="context-sub-text">${
              snap.activeClimbIndex > 0
                ? `Do konca klanca ${formatDistanceShort(snap.remainingDistMeters)} (+${Math.round(snap.remainingGainMeters)} m)`
                : 'Skok na naslednji klanec je na voljo v spodnji vrstici.'
            }</div>
          </div>
          <span class="context-badge tabular">${badge}</span>
        </div>
      `;
      return;
    }

    // Brez prihajajočega odcepa v načinih A/C
    const key = `free:${snap.climbName}:${snap.status}`;
    if (this.lastJunctionKey === key) return;
    this.lastJunctionKey = key;
    card.className = 'context-card';
    card.innerHTML = `
      <div class="context-top">
        <div>
          <div class="context-main-text">${snap.climbName}</div>
          <div class="context-sub-text">${
            snap.mode === 'local'
              ? 'Offline lokalni graf · ni prihajajočih odcepov v 1,5 km'
              : 'Ni prihajajočih odcepov v naslednjih 1,5 km'
          }</div>
        </div>
        <span class="context-badge">${snap.status === 'climb' ? 'VZPON' : snap.status === 'descent' ? 'SPUST' : 'RAVNINA'}</span>
      </div>
    `;
  }
}
