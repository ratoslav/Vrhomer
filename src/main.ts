import './styles.css';
import type {
  ActivePanel,
  AppSettings,
  ClimbSnapshot,
  DataMode,
  DownloadProgress,
  GeoPoint,
  GpxRoute,
  MapBaseStyle,
  MapLayout,
  PlaceResult,
  ProfileRangeMode,
  RoadGraph,
  RouteProfile,
  TileCacheStats,
} from './types';
import {
  evaluateGpxPosition,
  evaluateGraphPosition,
  matchPositionToRoute,
  type SummitLockState,
} from './core/climbEngine';
import { parseGpx } from './core/gpxParser';
import { calculateCyclingRoute, searchPlaces } from './core/routing';
import { RoadTileManager } from './core/tileManager';
import { GpsTracker, type GpsFix } from './core/gpsTracker';
import { HeartRateManager } from './core/heartRate';
import { WakeLockManager } from './core/wakeLock';
import {
  formatDistanceShort,
  formatSlNumber,
  haversineMeters,
  headingDiffDeg,
} from './core/geo';
import { HudView } from './ui/hud';

const SETTINGS_KEY = 'vrhomer-settings-v2';
const LAST_POS_KEY = 'vrhomer-last-gps-v1';

const PROFILE_RANGE_ORDER: ProfileRangeMode[] = [500, 1000, 1500, 3000, 'summit'];

const MAP_LAYOUT_ORDER: MapLayout[] = ['off', 'top', 'split', 'full'];
const MAP_LAYOUT_NAMES: Record<MapLayout, string> = {
  off: 'Brez zemljevida',
  top: 'Zemljevid zgoraj',
  split: 'Večji zemljevid',
  full: 'Zemljevid čez celo',
};

function loadSettings(): AppSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<AppSettings>;
      return {
        maxHr: typeof parsed.maxHr === 'number' ? parsed.maxHr : 190,
        gpxSmoothWindowMeters:
          typeof parsed.gpxSmoothWindowMeters === 'number'
            ? parsed.gpxSmoothWindowMeters
            : 65,
        autoWakeLock:
          typeof parsed.autoWakeLock === 'boolean' ? parsed.autoWakeLock : true,
        mapLayout:
          parsed.mapLayout && MAP_LAYOUT_ORDER.includes(parsed.mapLayout)
            ? parsed.mapLayout
            : 'split',
        mapBaseStyle:
          parsed.mapBaseStyle === 'cyclosm' ||
          parsed.mapBaseStyle === 'opentopo' ||
          parsed.mapBaseStyle === 'osm-dark'
            ? parsed.mapBaseStyle
            : 'cyclosm',
        mapZoom:
          typeof parsed.mapZoom === 'number' && parsed.mapZoom >= 11.5 && parsed.mapZoom <= 18
            ? parsed.mapZoom
            : 15.0,
        profileRange:
          parsed.profileRange && PROFILE_RANGE_ORDER.includes(parsed.profileRange)
            ? parsed.profileRange
            : 1500,
        navEnabled: typeof parsed.navEnabled === 'boolean' ? parsed.navEnabled : true,
        mapHeadingUp:
          typeof parsed.mapHeadingUp === 'boolean' ? parsed.mapHeadingUp : true,
        mapTilesEnabled:
          typeof parsed.mapTilesEnabled === 'boolean' ? parsed.mapTilesEnabled : true,
        autoTileStreaming:
          typeof parsed.autoTileStreaming === 'boolean'
            ? parsed.autoTileStreaming
            : true,
        routeProfile:
          parsed.routeProfile === 'fastbike' ||
          parsed.routeProfile === 'trekking' ||
          parsed.routeProfile === 'mtb'
            ? parsed.routeProfile
            : 'trekking',
      };
    }
  } catch {
    // uporabi privzeto
  }
  return {
    maxHr: 190,
    gpxSmoothWindowMeters: 65,
    autoWakeLock: true,
    mapLayout: 'split',
    mapBaseStyle: 'cyclosm',
    mapZoom: 15.0,
    profileRange: 1500,
    navEnabled: true,
    mapHeadingUp: true,
    mapTilesEnabled: true,
    autoTileStreaming: true,
    routeProfile: 'trekking',
  };
}

function saveSettings(settings: AppSettings): void {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // tiho prezri
  }
}

function loadLastKnownPos(): GeoPoint {
  try {
    const raw = localStorage.getItem(LAST_POS_KEY);
    if (raw) {
      const p = JSON.parse(raw) as Partial<GeoPoint>;
      if (typeof p.lat === 'number' && typeof p.lon === 'number') {
        return { lat: p.lat, lon: p.lon };
      }
    }
  } catch {
    // privzeta lokacija (Nova Gorica)
  }
  return { lat: 45.956, lon: 13.6484 };
}

function saveLastKnownPos(pt: GeoPoint): void {
  try {
    localStorage.setItem(LAST_POS_KEY, JSON.stringify(pt));
  } catch {
    // tiho prezri
  }
}

function formatClimbCount(count: number): string {
  const mod100 = count % 100;
  if (mod100 === 1) return `${count} klanec`;
  if (mod100 === 2) return `${count} klanca`;
  if (mod100 === 3 || mod100 === 4) return `${count} klanci`;
  return `${count} klancev`;
}

class CyclingComputerApp {
  private settings: AppSettings = loadSettings();
  private mode: DataMode = 'local';
  private activePanel: ActivePanel = 'ride';

  private gpxRoute: GpxRoute | null = null;
  private gpxRawXml: string | null = null;
  private gpxFileName = '';

  private localGraph: RoadGraph | null = null;
  private tileStats: TileCacheStats = {
    roadTileCount: 0,
    terrainTileCount: 0,
    approxMb: 0,
    activeTileKey: null,
    loadingTileKey: null,
    queuedCount: 0,
  };

  private tileManager: RoadTileManager;
  private gps: GpsTracker;
  private hr: HeartRateManager;
  private wakeLock: WakeLockManager;
  private hud: HudView;

  private lastGpsFix: GpsFix | null = null;
  private lastEvaluatedFix: GpsFix | null = null;
  private lastEvaluatedAtMs = 0;
  private lastKnownPos: GeoPoint = loadLastKnownPos();
  private lastMatchedEdgeId: string | undefined;
  private summitLockRef: { current: SummitLockState | null } = { current: null };

  // Stanje ročnega prenosa Okolica (10 km / 20 km / koridor)
  private downloadRadiusKm: 10 | 20 = 10;
  private downloadCenterLat: number;
  private downloadCenterLon: number;
  private downloadAbort: AbortController | null = null;
  private downloadProgress: DownloadProgress = {
    phase: 'idle',
    message: '',
    percent: 0,
  };

  private gpxError: string | null = null;
  private gpsError: string | null = null;

  // Stanje zavihka Cilj / Pot (A → B navigacija)
  private routeStartQuery = 'Moja GPS lokacija';
  private routeEndQuery = '';
  private routeStartPlace: PlaceResult | null;
  private routeEndPlace: PlaceResult | null = null;
  private routeSearchTarget: 'start' | 'end' = 'end';
  private routeSearchResults: PlaceResult[] = [];
  private routeSearching = false;
  private routeSearchTimer: number | null = null;
  private routeCalcAbort: AbortController | null = null;
  private routeProgress: DownloadProgress = {
    phase: 'idle',
    message: '',
    percent: 0,
  };

  constructor(root: HTMLElement) {
    this.downloadCenterLat = this.lastKnownPos.lat;
    this.downloadCenterLon = this.lastKnownPos.lon;
    this.routeStartPlace = {
      name: 'Zadnja lokacija',
      subtitle: `${this.lastKnownPos.lat.toFixed(4)}, ${this.lastKnownPos.lon.toFixed(4)}`,
      lat: this.lastKnownPos.lat,
      lon: this.lastKnownPos.lon,
    };

    this.tileManager = new RoadTileManager((graph, stats) => {
      this.localGraph = graph;
      this.tileStats = stats;
      this.evaluateAndRender();
      if (this.activePanel === 'download') {
        this.renderDrawer();
      }
    });
    this.tileManager.setAutoStreaming(this.settings.autoTileStreaming);

    this.hr = new HeartRateManager(() => {
      if (this.hud) this.evaluateAndRender();
    });

    this.gps = new GpsTracker(
      (fix) => {
        this.gpsError = null;
        const firstFix = !this.lastGpsFix;
        this.lastGpsFix = fix;
        this.lastKnownPos = { lat: fix.lat, lon: fix.lon };
        saveLastKnownPos(this.lastKnownPos);
        this.hud.setFallbackCenter(this.lastKnownPos);

        if (firstFix) {
          this.downloadCenterLat = fix.lat;
          this.downloadCenterLon = fix.lon;
          this.routeStartPlace = {
            name: 'Moja GPS lokacija',
            subtitle: `${fix.lat.toFixed(4)}, ${fix.lon.toFixed(4)}`,
            lat: fix.lat,
            lon: fix.lon,
          };
          this.routeStartQuery = 'Moja GPS lokacija';
        }

        const nowMs = Date.now();
        // Varčevanje z baterijo pri mirovanju: če se nismo premaknili za ≥ 2 m in smer ni spremenjena, preskoči težek izračun.
        if (!firstFix && this.lastEvaluatedFix && nowMs - this.lastEvaluatedAtMs < 4000) {
          const movedM = haversineMeters(
            { lat: this.lastEvaluatedFix.lat, lon: this.lastEvaluatedFix.lon },
            { lat: fix.lat, lon: fix.lon }
          );
          const turnDiff =
            fix.headingDeg !== null && this.lastEvaluatedFix.headingDeg !== null
              ? headingDiffDeg(fix.headingDeg, this.lastEvaluatedFix.headingDeg)
              : 0;
          if (movedM < 2.2 && turnDiff < 10 && fix.speedKmh < 1.2) {
            return;
          }
        }

        this.lastEvaluatedFix = fix;
        this.lastEvaluatedAtMs = nowMs;

        const snap = this.evaluateAndRender();
        void this.tileManager.updatePosition(
          fix.lat,
          fix.lon,
          fix.headingDeg,
          Boolean(snap?.reachedBoundaryWhileClimbing)
        );
      },
      (msg) => {
        this.gpsError = msg;
        this.hud.showToast(msg);
      }
    );

    this.wakeLock = new WakeLockManager((active, supported) => {
      this.hud.setWakeLockStatus(active, supported);
    });

    this.hud = new HudView(root, {
      onTabSelect: (panel) => this.openPanel(panel),
      onCycleMapLayout: () => {
        const idx = MAP_LAYOUT_ORDER.indexOf(this.settings.mapLayout);
        const next = MAP_LAYOUT_ORDER[(idx + 1) % MAP_LAYOUT_ORDER.length];
        this.setMapLayout(next);
      },
      onToggleHeadingUp: () => {
        this.settings.mapHeadingUp = !this.settings.mapHeadingUp;
        saveSettings(this.settings);
        this.hud.setMapOptions(
          this.settings.mapHeadingUp,
          this.settings.mapTilesEnabled,
          this.settings.mapBaseStyle
        );
        this.hud.showToast(
          this.settings.mapHeadingUp ? 'Zemljevid: smer vožnje' : 'Zemljevid: sever zgoraj'
        );
      },
      onMapZoomChange: (zoom) => {
        this.settings.mapZoom = Number(zoom.toFixed(2));
        saveSettings(this.settings);
      },
      onProfileZoomStep: (dir) => {
        const idx = PROFILE_RANGE_ORDER.indexOf(this.settings.profileRange);
        // 'in' -> manjši razpon (povečava detajla), 'out' -> večji razpon (širši pregled)
        const nextIdx =
          dir === 'in'
            ? Math.max(0, idx - 1)
            : Math.min(PROFILE_RANGE_ORDER.length - 1, idx + 1);
        if (nextIdx !== idx) {
          this.setProfileRange(PROFILE_RANGE_ORDER[nextIdx]);
        }
      },
      onProfileCycle: () => {
        const idx = PROFILE_RANGE_ORDER.indexOf(this.settings.profileRange);
        const next = PROFILE_RANGE_ORDER[(idx + 1) % PROFILE_RANGE_ORDER.length];
        this.setProfileRange(next);
      },
    });

    this.hud.setFallbackCenter(this.lastKnownPos);
    this.hud.setMapLayout(this.settings.mapLayout);
    this.hud.setMapZoom(this.settings.mapZoom);
    this.hud.setProfileRangeLabel(this.settings.profileRange);
    this.hud.setMapOptions(
      this.settings.mapHeadingUp,
      this.settings.mapTilesEnabled,
      this.settings.mapBaseStyle
    );
    this.hud.setWakeLockStatus(false, this.wakeLock.isSupported());
    this.hr.setMaxHr(this.settings.maxHr);

    if (this.settings.autoWakeLock) {
      void this.wakeLock.enable();
    }

    document.addEventListener(
      'pointerdown',
      () => {
        if (this.settings.autoWakeLock && !this.wakeLock.isActive()) {
          void this.wakeLock.enable();
        }
      },
      { once: true }
    );

    this.registerServiceWorker();

    // Zaženi živi GPS takoj ob odprtju aplikacije!
    this.gps.start();

    // Naloži shranjene ploščice okoli zadnje znane lokacije takoj za hiter prikaz.
    void this.tileManager.init().then(() => {
      void this.tileManager.updatePosition(
        this.lastKnownPos.lat,
        this.lastKnownPos.lon,
        null,
        false
      );
    });

    this.evaluateAndRender();
  }

  private setProfileRange(range: ProfileRangeMode): void {
    this.settings.profileRange = range;
    saveSettings(this.settings);
    this.hud.setProfileRangeLabel(range);
    const label =
      range === 'summit'
        ? 'Cel klanec'
        : range >= 1000
          ? `${formatSlNumber(range / 1000, 1)} km`
          : `${range} m`;
    this.hud.showToast(`Profil: ${label}`);
    this.evaluateAndRender();
  }

  private setMapLayout(layout: MapLayout): void {
    this.settings.mapLayout = layout;
    saveSettings(this.settings);
    this.hud.setMapLayout(layout);
    this.hud.showToast(MAP_LAYOUT_NAMES[layout]);
    this.evaluateAndRender();
    if (this.activePanel === 'settings') this.renderDrawer();
  }

  private registerServiceWorker(): void {
    if ('serviceWorker' in navigator && import.meta.env.PROD) {
      window.addEventListener('load', () => {
        void navigator.serviceWorker.register('./sw.js').catch(() => {
          // tiho prezri
        });
      });
    }
  }

  private getActiveRouteLabel(): string {
    if (this.mode === 'gpx') {
      if (this.gpxRoute?.sourceKind === 'routed') return 'Navigacija';
      if (this.gpxRoute?.sourceKind === 'offline-routed') return 'Offline pot';
      return this.gpxRoute ? 'GPX ruta' : 'GPX';
    }
    return this.tileStats.roadTileCount > 0 ? 'Prosta vožnja' : 'GPS';
  }

  private openPanel(panel: ActivePanel): void {
    this.activePanel = this.activePanel === panel && panel !== 'ride' ? 'ride' : panel;
    this.hud.setActivePanel(this.activePanel);
    if (this.activePanel !== 'ride') {
      this.renderDrawer();
    }
  }

  private loadGpxFromText(xmlText: string, fileName: string): void {
    this.gpxError = null;
    try {
      const route = parseGpx(xmlText, fileName, this.settings.gpxSmoothWindowMeters);
      this.gpxRawXml = xmlText;
      this.gpxFileName = fileName;
      this.gpxRoute = route;
      this.mode = 'gpx';
      this.summitLockRef.current = null;
      this.hud.showToast(`GPX naložen: ${formatClimbCount(route.climbs.length)}`);
      this.evaluateAndRender();
      this.renderDrawer();
    } catch (err) {
      this.gpxError =
        err instanceof Error ? err.message : 'Napaka pri branju GPX datoteke.';
      this.hud.showToast(this.gpxError);
      this.renderDrawer();
    }
  }

  private async handleDownloadRadius(): Promise<void> {
    if (this.downloadAbort) return;
    this.downloadAbort = new AbortController();

    this.downloadProgress = {
      phase: 'roads',
      message: `Pripravljam prenos ${this.downloadRadiusKm} km (vse ceste + gozdne poti + Mapterhorn LiDAR)…`,
      percent: 4,
    };
    this.renderDrawer();

    try {
      const count = await this.tileManager.prefetchRadius(
        this.downloadCenterLat,
        this.downloadCenterLon,
        this.downloadRadiusKm,
        (message, percent) => {
          this.downloadProgress = { phase: 'elevation', message, percent };
          if (this.activePanel === 'download') this.renderDrawer();
        },
        this.downloadAbort.signal
      );

      this.downloadProgress = {
        phase: 'done',
        message: `Končano! Prenesenih ${count} novih ploščic · skupaj ${this.tileStats.roadTileCount} ploščic offline (~${formatSlNumber(this.tileStats.approxMb, 1)} MB).`,
        percent: 100,
      };
      this.hud.showToast('Okolica shranjena 100 % offline!');
      this.evaluateAndRender();
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : 'Prenos okolice ni uspel.';
      this.downloadProgress = { phase: 'error', message: msg, percent: 0 };
      this.hud.showToast(msg);
    } finally {
      this.downloadAbort = null;
      if (this.activePanel === 'download') this.renderDrawer();
    }
  }

  private async handleDownloadCorridor(): Promise<void> {
    if (!this.gpxRoute || this.downloadAbort) return;
    this.downloadAbort = new AbortController();
    this.downloadProgress = {
      phase: 'roads',
      message: 'Prenašam offline koridor vseh poti vzdolž aktivne rute…',
      percent: 5,
    };
    this.renderDrawer();

    try {
      const pts = this.gpxRoute.points.map((p) => ({ lat: p.lat, lon: p.lon }));
      const count = await this.tileManager.prefetchCorridor(
        pts,
        (message, percent) => {
          this.downloadProgress = { phase: 'elevation', message, percent };
          if (this.activePanel === 'download' || this.activePanel === 'route') {
            this.renderDrawer();
          }
        },
        this.downloadAbort.signal
      );
      this.downloadProgress = {
        phase: 'done',
        message: `Koridor shranjen (${count} novih ploščic) — celotna pot z vsemi odcepi deluje offline!`,
        percent: 100,
      };
      this.hud.showToast('Offline koridor shranjen!');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Prenos koridorja ni uspel.';
      this.downloadProgress = { phase: 'error', message: msg, percent: 0 };
      this.hud.showToast(msg);
    } finally {
      this.downloadAbort = null;
      if (this.activePanel === 'download' || this.activePanel === 'route') {
        this.renderDrawer();
      }
    }
  }

  private evaluateAndRender(): ClimbSnapshot | null {
    if (!this.hud) return null;
    let snap: ClimbSnapshot | null = null;

    if (this.lastGpsFix) {
      if (this.mode === 'gpx' && this.gpxRoute) {
        const matched = matchPositionToRoute(
          this.gpxRoute,
          this.lastGpsFix.lat,
          this.lastGpsFix.lon
        );
        snap = evaluateGpxPosition(
          this.gpxRoute,
          matched.distMeters,
          this.lastGpsFix.speedKmh,
          this.settings.profileRange
        );
        snap.lateralDistMeters = matched.lateralDistMeters;
        snap.offRoute = matched.lateralDistMeters > 90;
      } else if (this.localGraph) {
        snap = evaluateGraphPosition(this.localGraph, {
          lat: this.lastGpsFix.lat,
          lon: this.lastGpsFix.lon,
          headingDeg: this.lastGpsFix.headingDeg,
          speedKmh: this.lastGpsFix.speedKmh,
          preferredEdgeId: this.lastMatchedEdgeId,
          profileRange: this.settings.profileRange,
          summitLockRef: this.summitLockRef,
        });
        if (snap?.matchedEdgeId) {
          this.lastMatchedEdgeId = snap.matchedEdgeId;
        }
      }
    } else if (this.mode === 'gpx' && this.gpxRoute) {
      // Dokler GPS še išče signal, prikaži pregled začetka načrtovane / GPX poti na zemljevidu.
      snap = evaluateGpxPosition(this.gpxRoute, 0, 0, this.settings.profileRange);
    }

    this.hud.update(snap, this.hr.getState(), {
      hasGpsFix: Boolean(this.lastGpsFix),
      gpsAccuracyMeters: this.lastGpsFix?.accuracyMeters ?? 0,
      routeLabel: this.getActiveRouteLabel(),
      maxHr: this.settings.maxHr,
      mapLayout: this.settings.mapLayout,
      navEnabled: this.settings.navEnabled,
      activeGraph: this.localGraph,
      activeGpx: this.mode === 'gpx' ? this.gpxRoute : null,
      tileStats: this.tileStats,
    });

    return snap;
  }

  private async runPlaceSearch(target: 'start' | 'end', query: string): Promise<void> {
    this.routeSearchTarget = target;
    const slot = this.hud
      .getDrawerElement()
      .querySelector<HTMLElement>('#route-search-results-slot');

    if (query.trim().length < 2) {
      this.routeSearchResults = [];
      this.routeSearching = false;
      if (slot) slot.innerHTML = '';
      return;
    }

    this.routeSearching = true;
    if (slot) slot.innerHTML = `<div class="status-note">Iščem lokacije…</div>`;
    try {
      const bias = this.lastGpsFix
        ? { lat: this.lastGpsFix.lat, lon: this.lastGpsFix.lon }
        : this.lastKnownPos;
      const results = await searchPlaces(query, bias);
      this.routeSearchResults = results;
    } catch (err) {
      this.routeSearchResults = [];
      this.hud.showToast(
        err instanceof Error ? err.message : 'Iskanje lokacije ni uspelo.'
      );
    } finally {
      this.routeSearching = false;
      if (this.activePanel === 'route') {
        this.updateRouteSearchSlot();
      }
    }
  }

  private updateRouteSearchSlot(): void {
    const slot = this.hud
      .getDrawerElement()
      .querySelector<HTMLElement>('#route-search-results-slot');
    if (!slot) return;

    if (this.routeSearching) {
      slot.innerHTML = `<div class="status-note">Iščem lokacije…</div>`;
      return;
    }
    if (this.routeSearchResults.length === 0) {
      slot.innerHTML = '';
      return;
    }

    slot.innerHTML = `
      <div class="search-results">
        ${this.routeSearchResults
          .map(
            (r, idx) => `
            <button class="search-result-btn" data-pick-place="${idx}" type="button">
              <span class="search-result-name">${r.name}</span>
              <span class="search-result-sub">${r.subtitle}</span>
            </button>`
          )
          .join('')}
      </div>
    `;

    slot.querySelectorAll<HTMLButtonElement>('[data-pick-place]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.dataset.pickPlace);
        const picked = this.routeSearchResults[idx];
        if (!picked) return;
        if (this.routeSearchTarget === 'start') {
          this.routeStartPlace = picked;
          this.routeStartQuery = picked.name;
        } else {
          this.routeEndPlace = picked;
          this.routeEndQuery = picked.name;
        }
        this.routeSearchResults = [];
        this.renderDrawer();
      });
    });
  }

  private async handleCalculateRoute(): Promise<void> {
    if (!this.routeStartPlace || !this.routeEndPlace) {
      this.hud.showToast('Izberite začetek in cilj.');
      return;
    }
    if (this.routeCalcAbort) return;
    this.routeCalcAbort = new AbortController();

    this.routeProgress = {
      phase: 'roads',
      message: 'Iščem pot…',
      percent: 12,
    };
    this.renderDrawer();

    try {
      const route = await calculateCyclingRoute({
        start: this.routeStartPlace,
        end: this.routeEndPlace,
        profile: this.settings.routeProfile,
        smoothWindowMeters: this.settings.gpxSmoothWindowMeters,
        offlineGraph: this.localGraph,
        signal: this.routeCalcAbort.signal,
        onProgress: (message, percent) => {
          this.routeProgress = { phase: 'elevation', message, percent };
          if (this.activePanel === 'route') this.renderDrawer();
        },
      });

      this.gpxRoute = route;
      this.gpxRawXml = null;
      this.mode = 'gpx';
      this.summitLockRef.current = null;

      if (this.settings.mapLayout === 'off') {
        this.settings.mapLayout = 'split';
        this.settings.navEnabled = true;
        saveSettings(this.settings);
        this.hud.setMapLayout('split');
      } else if (!this.settings.navEnabled) {
        this.settings.navEnabled = true;
        saveSettings(this.settings);
      }

      this.routeProgress = {
        phase: 'done',
        message: `Pot pripravljena: ${formatSlNumber(route.totalDist / 1000, 1)} km, +${Math.round(route.totalGain)} m, ${formatClimbCount(route.climbs.length)}.`,
        percent: 100,
      };
      this.hud.showToast(`Pot pripravljena (${formatClimbCount(route.climbs.length)})`);
      this.evaluateAndRender();
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : 'Izračun poti ni uspel.';
      this.routeProgress = { phase: 'error', message: msg, percent: 0 };
      this.hud.showToast(msg);
    } finally {
      this.routeCalcAbort = null;
      if (this.activePanel === 'route') this.renderDrawer();
    }
  }

  private renderDrawer(): void {
    const drawer = this.hud.getDrawerElement();
    if (this.activePanel === 'route') {
      this.renderRoutePanel(drawer);
    } else if (this.activePanel === 'gpx') {
      this.renderGpxPanel(drawer);
    } else if (this.activePanel === 'download') {
      this.renderDownloadPanel(drawer);
    } else if (this.activePanel === 'settings') {
      this.renderSettingsPanel(drawer);
    }
  }

  private renderRoutePanel(drawer: HTMLElement): void {
    const busy =
      this.routeProgress.phase === 'roads' ||
      this.routeProgress.phase === 'elevation';

    const activeRouted =
      this.gpxRoute &&
      (this.gpxRoute.sourceKind === 'routed' ||
        this.gpxRoute.sourceKind === 'offline-routed')
        ? this.gpxRoute
        : null;

    const climbsHtml = activeRouted?.climbs.length
      ? activeRouted.climbs
          .map(
            (c) => `
            <div class="list-item">
              <div class="list-item-info">
                <div class="list-item-title">${c.name} · ${formatDistanceShort(c.lengthMeters)}</div>
                <div class="list-item-sub tabular">+${Math.round(c.gainMeters)} m · povp. ${formatSlNumber(c.avgGrade, 1)} % (max ${formatSlNumber(c.maxGrade, 1)} %)</div>
              </div>
            </div>`
          )
          .join('')
      : `<div class="status-note">Na izračunani poti ni klancev ≥ 30 m s povprečnim naklonom nad 3 %.</div>`;

    drawer.innerHTML = `
      <div class="drawer-header">
        <h2 class="drawer-title">Cilj / Pot</h2>
        <button class="icon-btn" id="drawer-close" type="button" aria-label="Zapri">×</button>
      </div>

      <div class="panel-section">
        <div class="panel-section-title">Tip poti (ceste / makadam / gozd)</div>
        <div class="seg-group cols-3">
          ${(
            [
              ['fastbike', 'Cesta'],
              ['trekking', 'Makadam'],
              ['mtb', 'Gozd / MTB'],
            ] as Array<[RouteProfile, string]>
          )
            .map(
              ([id, label]) =>
                `<button class="seg-btn ${this.settings.routeProfile === id ? 'active' : ''}" data-route-profile="${id}" type="button">${label}</button>`
            )
            .join('')}
        </div>

        <div class="panel-section-title" style="margin-top:4px">Začetek poti</div>
        <div class="route-input-row">
          <input class="text-input" id="route-start-input" type="text" placeholder="Vpiši kraj ali koordinate…" value="${this.routeStartQuery}" />
          <button class="route-mini-btn" id="route-start-search" type="button">Išči</button>
          <button class="route-mini-btn" id="route-use-gps" type="button" title="Uporabi trenutno GPS lokacijo">GPS</button>
        </div>
        <div class="selected-place-tag ${this.routeStartPlace ? '' : 'missing'}">
          <span>${this.routeStartPlace ? `● ${this.routeStartPlace.name}` : 'Ni izbranega začetka'}</span>
          <button class="route-mini-btn" id="route-swap-btn" type="button" title="Zamenjaj začetek in cilj">⇅</button>
        </div>

        <div class="panel-section-title" style="margin-top:4px">Cilj navigacije</div>
        <div class="route-input-row">
          <input class="text-input" id="route-end-input" type="text" placeholder="npr. Cerje, Katarina, Sabotin, Bled…" value="${this.routeEndQuery}" />
          <button class="route-mini-btn" id="route-end-search" type="button">Išči</button>
        </div>
        <div class="selected-place-tag ${this.routeEndPlace ? '' : 'missing'}">
          <span>${this.routeEndPlace ? `⚑ ${this.routeEndPlace.name}` : 'Vpiši cilj in izberi s seznama'}</span>
        </div>

        <div id="route-search-results-slot"></div>

        <div class="btn-row" style="margin-top:4px">
          <button class="btn green" id="route-calc-btn" type="button" ${
            busy || !this.routeStartPlace || !this.routeEndPlace ? 'disabled' : ''
          }>Izračunaj pot</button>
          ${
            busy
              ? `<button class="btn danger" id="route-cancel-btn" type="button">Prekliči</button>`
              : ''
          }
        </div>

        ${
          this.routeProgress.phase !== 'idle'
            ? `
          <div class="progress-wrap">
            <div class="progress-track">
              <div class="progress-fill" style="width:${this.routeProgress.percent}%"></div>
            </div>
            <div class="status-note ${
              this.routeProgress.phase === 'error'
                ? 'error'
                : this.routeProgress.phase === 'done'
                  ? 'ok'
                  : ''
            }">${this.routeProgress.message}</div>
          </div>`
            : `<div class="status-note">BRouter izračuna pravo cestno, makadamsko ali gozdno pot; brez interneta uporabi shranjene offline ploščice.</div>`
        }
      </div>

      ${
        activeRouted
          ? `
        <div class="panel-section">
          <div class="panel-section-title">Aktivna navigirana pot</div>
          <div class="list-item-title">${activeRouted.name}</div>
          <div class="list-item-sub tabular">
            ${formatSlNumber(activeRouted.totalDist / 1000, 1)} km · +${Math.round(activeRouted.totalGain)} m · ${formatClimbCount(activeRouted.climbs.length)}
          </div>
          <div class="btn-row" style="margin-top:4px">
            <button class="btn primary" id="route-go-btn" type="button">Prikaži na zemljevidu</button>
            <button class="btn" id="route-corridor-btn" type="button">Prenesi offline koridor</button>
          </div>
          <div class="btn-row">
            <button class="btn danger" id="route-clear-btn" type="button">Končaj navigacijo (prosta vožnja)</button>
          </div>
          <div class="list-stack" style="margin-top:6px">${climbsHtml}</div>
        </div>`
          : ''
      }
    `;

    drawer.querySelector('#drawer-close')?.addEventListener('click', () => this.openPanel('ride'));

    drawer.querySelectorAll<HTMLButtonElement>('[data-route-profile]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.settings.routeProfile = btn.dataset.routeProfile as RouteProfile;
        saveSettings(this.settings);
        this.renderDrawer();
      });
    });

    const startInput = drawer.querySelector<HTMLInputElement>('#route-start-input')!;
    const endInput = drawer.querySelector<HTMLInputElement>('#route-end-input')!;

    const scheduleSearch = (target: 'start' | 'end', value: string) => {
      if (target === 'start') this.routeStartQuery = value;
      else this.routeEndQuery = value;
      if (this.routeSearchTimer) window.clearTimeout(this.routeSearchTimer);
      this.routeSearchTimer = window.setTimeout(() => {
        void this.runPlaceSearch(target, value);
      }, 420);
    };

    startInput.addEventListener('input', () => scheduleSearch('start', startInput.value));
    endInput.addEventListener('input', () => scheduleSearch('end', endInput.value));
    startInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        if (this.routeSearchTimer) window.clearTimeout(this.routeSearchTimer);
        void this.runPlaceSearch('start', startInput.value);
      }
    });
    endInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        if (this.routeSearchTimer) window.clearTimeout(this.routeSearchTimer);
        void this.runPlaceSearch('end', endInput.value);
      }
    });

    drawer.querySelector('#route-start-search')?.addEventListener('click', () => {
      if (this.routeSearchTimer) window.clearTimeout(this.routeSearchTimer);
      void this.runPlaceSearch('start', startInput.value);
    });
    drawer.querySelector('#route-end-search')?.addEventListener('click', () => {
      if (this.routeSearchTimer) window.clearTimeout(this.routeSearchTimer);
      void this.runPlaceSearch('end', endInput.value);
    });

    drawer.querySelector('#route-use-gps')?.addEventListener('click', async () => {
      try {
        const pos = await this.gps.getCurrentPositionOnce();
        this.routeStartPlace = {
          name: 'Moja GPS lokacija',
          subtitle: `${pos.lat.toFixed(4)}, ${pos.lon.toFixed(4)}`,
          lat: pos.lat,
          lon: pos.lon,
        };
        this.routeStartQuery = 'Moja GPS lokacija';
        this.routeSearchResults = [];
        this.hud.showToast('Začetek nastavljen na GPS');
        this.renderDrawer();
      } catch (err) {
        this.hud.showToast(
          err instanceof Error ? err.message : 'GPS lokacija ni na voljo.'
        );
      }
    });

    drawer.querySelector('#route-swap-btn')?.addEventListener('click', () => {
      const tmpPlace = this.routeStartPlace;
      this.routeStartPlace = this.routeEndPlace;
      this.routeEndPlace = tmpPlace;
      const tmpQ = this.routeStartQuery;
      this.routeStartQuery = this.routeEndQuery;
      this.routeEndQuery = tmpQ;
      this.renderDrawer();
    });

    this.updateRouteSearchSlot();

    drawer.querySelector('#route-calc-btn')?.addEventListener('click', () => {
      void this.handleCalculateRoute();
    });
    drawer.querySelector('#route-cancel-btn')?.addEventListener('click', () => {
      this.routeCalcAbort?.abort();
    });
    drawer.querySelector('#route-go-btn')?.addEventListener('click', () => {
      this.openPanel('ride');
    });
    drawer.querySelector('#route-corridor-btn')?.addEventListener('click', () => {
      this.openPanel('download');
      void this.handleDownloadCorridor();
    });
    drawer.querySelector('#route-clear-btn')?.addEventListener('click', () => {
      this.mode = 'local';
      this.gpxRoute = null;
      this.summitLockRef.current = null;
      this.hud.showToast('Preklopljeno na prosto vožnjo');
      this.evaluateAndRender();
      this.renderDrawer();
    });
  }

  private renderGpxPanel(drawer: HTMLElement): void {
    const climbs = this.gpxRoute?.climbs ?? [];
    const climbsHtml = this.gpxRoute
      ? climbs.length > 0
        ? climbs
            .map(
              (c) => `
              <div class="list-item">
                <div class="list-item-info">
                  <div class="list-item-title">${c.name} · ${formatDistanceShort(c.lengthMeters)}</div>
                  <div class="list-item-sub tabular">+${Math.round(c.gainMeters)} m · povp. ${formatSlNumber(c.avgGrade, 1)} % (max ${formatSlNumber(c.maxGrade, 1)} %)</div>
                </div>
              </div>`
            )
            .join('')
        : `<div class="status-note">Na tej ruti ni zaznanih klancev (pogoj: ≥ 30 m vzpona in povp. naklon &gt; 3 %).</div>`
      : `<div class="status-note">Naložite .gpx datoteko za samodejno glajenje višine, zaznavo klancev in GPS vodenje.</div>`;

    drawer.innerHTML = `
      <div class="drawer-header">
        <h2 class="drawer-title">Uvoz GPX rute</h2>
        <button class="icon-btn" id="drawer-close" type="button" aria-label="Zapri">×</button>
      </div>

      <div class="dropzone" id="gpx-dropzone">
        <strong>Povleci .gpx datoteko sem ali tapni za izbiro</strong>
        <span>Razčleni &lt;trkpt&gt;, izračuna Haversine razdaljo, zgladi višino in zazna klance</span>
        <input type="file" id="gpx-file-input" accept=".gpx,application/gpx+xml,text/xml" hidden />
      </div>

      ${this.gpxError ? `<div class="status-note error">${this.gpxError}</div>` : ''}

      <div class="panel-section">
        <div class="field-row">
          <span>Okno glajenja višine (50–100 m)</span>
          <strong class="tabular" id="smooth-win-val">${this.settings.gpxSmoothWindowMeters} m</strong>
        </div>
        <input class="range-input" id="smooth-win-slider" type="range" min="50" max="100" step="5" value="${this.settings.gpxSmoothWindowMeters}" />
        <div class="status-note">Odstrani GPS višinski šum brez uporabe barometra.</div>
      </div>

      ${
        this.gpxRoute
          ? `
        <div class="panel-section">
          <div class="panel-section-title">Aktivna GPX ruta</div>
          <div class="list-item-title">${this.gpxRoute.name}</div>
          <div class="list-item-sub tabular">
            ${formatSlNumber(this.gpxRoute.totalDist / 1000, 2)} km · +${Math.round(this.gpxRoute.totalGain)} m · ${this.gpxRoute.points.length} točk
          </div>
          <div class="btn-row" style="margin-top:4px">
            <button class="btn" id="gpx-corridor-btn" type="button">Prenesi offline koridor</button>
            <button class="btn danger" id="gpx-clear-btn" type="button">Zapri GPX</button>
          </div>
          <div class="list-stack" style="margin-top:6px">${climbsHtml}</div>
        </div>`
          : ''
      }
    `;

    drawer.querySelector('#drawer-close')?.addEventListener('click', () => this.openPanel('ride'));

    const dropzone = drawer.querySelector<HTMLElement>('#gpx-dropzone')!;
    const fileInput = drawer.querySelector<HTMLInputElement>('#gpx-file-input')!;

    const readFile = (file: File) => {
      const reader = new FileReader();
      reader.onload = () => {
        if (typeof reader.result === 'string') {
          this.loadGpxFromText(reader.result, file.name);
        }
      };
      reader.onerror = () => {
        this.gpxError = 'Branje izbrane datoteke ni uspelo.';
        this.renderDrawer();
      };
      reader.readAsText(file);
    };

    dropzone.addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', () => {
      const file = fileInput.files?.[0];
      if (file) readFile(file);
    });
    dropzone.addEventListener('dragover', (e) => {
      e.preventDefault();
      dropzone.classList.add('dragover');
    });
    dropzone.addEventListener('dragleave', () => {
      dropzone.classList.remove('dragover');
    });
    dropzone.addEventListener('drop', (e) => {
      e.preventDefault();
      dropzone.classList.remove('dragover');
      const file = e.dataTransfer?.files?.[0];
      if (file) readFile(file);
    });

    const smoothSlider = drawer.querySelector<HTMLInputElement>('#smooth-win-slider')!;
    const smoothVal = drawer.querySelector<HTMLElement>('#smooth-win-val')!;
    smoothSlider.addEventListener('input', () => {
      const val = Number(smoothSlider.value);
      this.settings.gpxSmoothWindowMeters = val;
      smoothVal.textContent = `${val} m`;
      saveSettings(this.settings);
    });
    smoothSlider.addEventListener('change', () => {
      if (this.gpxRawXml) {
        this.loadGpxFromText(this.gpxRawXml, this.gpxFileName || 'GPX');
      }
    });

    drawer.querySelector('#gpx-corridor-btn')?.addEventListener('click', () => {
      this.openPanel('download');
      void this.handleDownloadCorridor();
    });

    drawer.querySelector('#gpx-clear-btn')?.addEventListener('click', () => {
      this.mode = 'local';
      this.gpxRoute = null;
      this.gpxRawXml = null;
      this.summitLockRef.current = null;
      this.hud.showToast('GPX zaprt — prosta vožnja');
      this.evaluateAndRender();
      this.renderDrawer();
    });
  }

  private renderDownloadPanel(drawer: HTMLElement): void {
    const busy =
      this.downloadProgress.phase === 'roads' ||
      this.downloadProgress.phase === 'elevation' ||
      this.downloadProgress.phase === 'saving';

    const s = this.tileStats;

    drawer.innerHTML = `
      <div class="drawer-header">
        <h2 class="drawer-title">Okolica in offline ploščice</h2>
        <button class="icon-btn" id="drawer-close" type="button" aria-label="Zapri">×</button>
      </div>

      <div class="panel-section">
        <div class="panel-section-title">Samodejno sprotno nalaganje med vožnjo</div>
        <div class="btn-row">
          <button class="btn ${this.settings.autoTileStreaming ? 'green' : ''}" id="auto-stream-toggle" type="button">
            Auto-nalaganje (5×5 km): ${this.settings.autoTileStreaming ? 'VKLOPLJENO' : 'IZKLOPLJENO'}
          </button>
        </div>
        <div class="status-note">
          Med vožnjo v ozadju sproti prenaša 5×5 km ploščice z <strong>VSEMI cestami, makadami, gozdnimi in pešpotmi</strong> ter <strong>Mapterhorn LiDAR/TINITALY višinami (~3,5 m, goli teren)</strong> vsaj <strong>10–12 km pred tabo</strong>.
        </div>
      </div>

      <div class="panel-section">
        <div class="panel-section-title">Ročni predprenos (za območja brez signala)</div>
        <div class="seg-group cols-2">
          ${([10, 20] as const)
            .map(
              (r) =>
                `<button class="seg-btn ${this.downloadRadiusKm === r ? 'active' : ''}" data-radius="${r}" type="button">${r} km (vse + gozdne)</button>`
            )
            .join('')}
        </div>

        <div class="coord-grid">
          <input class="text-input" id="dl-lat" type="number" step="0.0001" value="${this.downloadCenterLat.toFixed(4)}" aria-label="Zemljepisna širina" />
          <input class="text-input" id="dl-lon" type="number" step="0.0001" value="${this.downloadCenterLon.toFixed(4)}" aria-label="Zemljepisna dolžina" />
        </div>
        <div class="btn-row">
          <button class="btn" id="dl-use-gps" type="button">Uporabi GPS</button>
          <button class="btn primary" id="dl-start-btn" type="button" ${busy ? 'disabled' : ''}>Prenesi ${this.downloadRadiusKm} km</button>
        </div>

        ${
          this.gpxRoute
            ? `<button class="btn green" id="dl-corridor-btn" type="button" ${busy ? 'disabled' : ''}>Prenesi offline koridor ob aktivni poti</button>`
            : ''
        }

        ${
          busy
            ? `<button class="btn danger" id="dl-cancel-btn" type="button">Prekliči prenos</button>`
            : ''
        }

        ${
          this.downloadProgress.phase !== 'idle'
            ? `
          <div class="progress-wrap">
            <div class="progress-track">
              <div class="progress-fill" style="width:${this.downloadProgress.percent}%"></div>
            </div>
            <div class="status-note ${
              this.downloadProgress.phase === 'error'
                ? 'error'
                : this.downloadProgress.phase === 'done'
                  ? 'ok'
                  : ''
            }">${this.downloadProgress.message}</div>
          </div>`
            : ''
        }
      </div>

      <div class="panel-section">
        <div class="panel-section-title">Shranjeno v telefonu (IndexedDB)</div>
        <div class="list-item">
          <div class="list-item-info">
            <div class="list-item-title tabular">${s.roadTileCount} cestnih ploščic · ${s.terrainTileCount} višinskih (z14 LiDAR)</div>
            <div class="list-item-sub tabular">Približno ${formatSlNumber(s.approxMb, 1)} MB offline ${
              s.loadingTileKey ? '· prenašam v ozadju…' : ''
            }</div>
          </div>
          <button class="btn danger" id="dl-clear-cache" type="button" ${s.roadTileCount === 0 && s.terrainTileCount === 0 ? 'disabled' : ''}>Počisti</button>
        </div>
      </div>
    `;

    drawer.querySelector('#drawer-close')?.addEventListener('click', () => this.openPanel('ride'));

    drawer.querySelector('#auto-stream-toggle')?.addEventListener('click', () => {
      this.settings.autoTileStreaming = !this.settings.autoTileStreaming;
      saveSettings(this.settings);
      this.tileManager.setAutoStreaming(this.settings.autoTileStreaming);
      this.hud.showToast(
        this.settings.autoTileStreaming
          ? 'Auto-nalaganje vklopljeno'
          : 'Auto-nalaganje izklopljeno'
      );
      this.renderDrawer();
    });

    drawer.querySelectorAll<HTMLButtonElement>('[data-radius]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.downloadRadiusKm = Number(btn.dataset.radius) as 10 | 20;
        this.renderDrawer();
      });
    });

    const latIn = drawer.querySelector<HTMLInputElement>('#dl-lat')!;
    const lonIn = drawer.querySelector<HTMLInputElement>('#dl-lon')!;
    latIn.addEventListener('change', () => {
      const v = Number.parseFloat(latIn.value);
      if (Number.isFinite(v)) this.downloadCenterLat = v;
    });
    lonIn.addEventListener('change', () => {
      const v = Number.parseFloat(lonIn.value);
      if (Number.isFinite(v)) this.downloadCenterLon = v;
    });

    drawer.querySelector('#dl-use-gps')?.addEventListener('click', async () => {
      try {
        const pos = await this.gps.getCurrentPositionOnce();
        this.downloadCenterLat = pos.lat;
        this.downloadCenterLon = pos.lon;
        this.hud.showToast('Središče nastavljeno na GPS');
        this.renderDrawer();
      } catch (err) {
        this.hud.showToast(
          err instanceof Error ? err.message : 'GPS lokacija ni na voljo.'
        );
      }
    });

    drawer.querySelector('#dl-start-btn')?.addEventListener('click', () => {
      void this.handleDownloadRadius();
    });
    drawer.querySelector('#dl-corridor-btn')?.addEventListener('click', () => {
      void this.handleDownloadCorridor();
    });
    drawer.querySelector('#dl-cancel-btn')?.addEventListener('click', () => {
      this.downloadAbort?.abort();
    });
    drawer.querySelector('#dl-clear-cache')?.addEventListener('click', async () => {
      await this.tileManager.clearCache();
      this.summitLockRef.current = null;
      this.hud.showToast('Offline predpomnilnik počiščen');
      this.evaluateAndRender();
      this.renderDrawer();
    });
  }

  private renderSettingsPanel(drawer: HTMLElement): void {
    const hrState = this.hr.getState();

    drawer.innerHTML = `
      <div class="drawer-header">
        <h2 class="drawer-title">Nastavitve</h2>
        <button class="icon-btn" id="drawer-close" type="button" aria-label="Zapri">×</button>
      </div>

      ${this.gpsError ? `<div class="status-note error">${this.gpsError}</div>` : ''}

      <div class="panel-section">
        <div class="panel-section-title">Postavitev zemljevida</div>
        <div class="seg-group">
          ${MAP_LAYOUT_ORDER.map(
            (l) =>
              `<button class="seg-btn ${this.settings.mapLayout === l ? 'active' : ''}" data-map-layout="${l}" type="button">${
                l === 'off' ? 'Brez' : l === 'top' ? 'Zgoraj' : l === 'split' ? 'Večji' : 'Cel'
              }</button>`
          ).join('')}
        </div>

        <div class="panel-section-title" style="margin-top:4px">Podlaga zemljevida</div>
        <div class="seg-group cols-3">
          ${(
            [
              ['cyclosm', 'CyclOSM'],
              ['opentopo', 'OpenTopo'],
              ['osm-dark', 'Temni OSM'],
            ] as Array<[MapBaseStyle, string]>
          )
            .map(
              ([id, label]) =>
                `<button class="seg-btn ${this.settings.mapBaseStyle === id ? 'active' : ''}" data-map-style="${id}" type="button">${label}</button>`
            )
            .join('')}
        </div>

        <div class="btn-row">
          <button class="btn ${this.settings.navEnabled ? 'green' : ''}" id="nav-toggle-btn" type="button">
            Navigacija: ${this.settings.navEnabled ? 'DA' : 'NE'}
          </button>
          <button class="btn ${this.settings.mapHeadingUp ? 'green' : ''}" id="map-heading-toggle" type="button">
            ${this.settings.mapHeadingUp ? 'Smer vožnje' : 'Sever zgoraj'}
          </button>
        </div>
        <div class="btn-row">
          <button class="btn ${this.settings.mapTilesEnabled ? 'green' : ''}" id="map-tiles-toggle" type="button">
            Spletna podlaga: ${this.settings.mapTilesEnabled ? 'DA' : 'NE'}
          </button>
        </div>
      </div>

      <div class="panel-section">
        <div class="panel-section-title">Srčni utrip (BLE 0x180D)</div>
        <div class="btn-row">
          <button class="btn ${hrState.connected ? 'danger' : 'primary'}" id="hr-ble-btn" type="button">
            ${hrState.connected ? `Odklopi (${hrState.deviceName ?? 'BLE'})` : 'Poveži BLE prsni pas'}
          </button>
        </div>
        ${hrState.error ? `<div class="status-note error">${hrState.error}</div>` : ''}
        <div class="field-row">
          <span>Maksimalni utrip (za HR cone)</span>
          <strong class="tabular" id="max-hr-val">${this.settings.maxHr} BPM</strong>
        </div>
        <input class="range-input" id="max-hr-slider" type="range" min="150" max="220" value="${this.settings.maxHr}" />
      </div>

      <div class="panel-section">
        <div class="panel-section-title">Zaslon (Wake Lock API)</div>
        <div class="btn-row">
          <button class="btn ${this.wakeLock.isActive() ? 'green' : ''}" id="wakelock-btn" type="button">
            ${this.wakeLock.isActive() ? '☀ Zaslon ostane buden' : 'Aktiviraj Wake Lock'}
          </button>
        </div>
        <div class="status-note">Vrhomer v2.2 · Mapterhorn ARSO LiDAR / TINITALY (~3,5 m) · 75 m glajenje · varčevanje z baterijo.</div>
      </div>
    `;

    drawer.querySelector('#drawer-close')?.addEventListener('click', () => this.openPanel('ride'));

    drawer.querySelectorAll<HTMLButtonElement>('[data-map-layout]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const layout = btn.dataset.mapLayout as MapLayout;
        if (layout) this.setMapLayout(layout);
      });
    });

    drawer.querySelectorAll<HTMLButtonElement>('[data-map-style]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const style = btn.dataset.mapStyle as MapBaseStyle;
        this.settings.mapBaseStyle = style;
        saveSettings(this.settings);
        this.hud.setMapOptions(
          this.settings.mapHeadingUp,
          this.settings.mapTilesEnabled,
          this.settings.mapBaseStyle
        );
        this.hud.showToast(
          style === 'cyclosm'
            ? 'Podlaga: CyclOSM (kolesarska)'
            : style === 'opentopo'
              ? 'Podlaga: OpenTopoMap (gozd + izohipse)'
              : 'Podlaga: Temni OSM'
        );
        this.renderDrawer();
      });
    });

    drawer.querySelector('#nav-toggle-btn')?.addEventListener('click', () => {
      this.settings.navEnabled = !this.settings.navEnabled;
      saveSettings(this.settings);
      this.hud.showToast(
        this.settings.navEnabled ? 'Navigacija vklopljena' : 'Navigacija izklopljena'
      );
      this.evaluateAndRender();
      this.renderDrawer();
    });

    drawer.querySelector('#map-heading-toggle')?.addEventListener('click', () => {
      this.settings.mapHeadingUp = !this.settings.mapHeadingUp;
      saveSettings(this.settings);
      this.hud.setMapOptions(
        this.settings.mapHeadingUp,
        this.settings.mapTilesEnabled,
        this.settings.mapBaseStyle
      );
      this.renderDrawer();
    });

    drawer.querySelector('#map-tiles-toggle')?.addEventListener('click', () => {
      this.settings.mapTilesEnabled = !this.settings.mapTilesEnabled;
      saveSettings(this.settings);
      this.hud.setMapOptions(
        this.settings.mapHeadingUp,
        this.settings.mapTilesEnabled,
        this.settings.mapBaseStyle
      );
      this.evaluateAndRender();
      this.renderDrawer();
    });

    drawer.querySelector('#hr-ble-btn')?.addEventListener('click', async () => {
      if (this.hr.getState().connected) {
        this.hr.disconnect();
      } else {
        await this.hr.connect();
      }
      this.renderDrawer();
    });

    const maxHrSlider = drawer.querySelector<HTMLInputElement>('#max-hr-slider');
    const maxHrVal = drawer.querySelector<HTMLElement>('#max-hr-val');
    maxHrSlider?.addEventListener('input', () => {
      const val = Number(maxHrSlider.value);
      this.settings.maxHr = val;
      this.hr.setMaxHr(val);
      if (maxHrVal) maxHrVal.textContent = `${val} BPM`;
      saveSettings(this.settings);
    });

    drawer.querySelector('#wakelock-btn')?.addEventListener('click', async () => {
      if (this.wakeLock.isActive()) {
        this.settings.autoWakeLock = false;
        await this.wakeLock.disable();
      } else {
        this.settings.autoWakeLock = true;
        await this.wakeLock.enable();
      }
      saveSettings(this.settings);
      this.renderDrawer();
    });
  }
}

const appRoot = document.getElementById('app');
if (appRoot) {
  new CyclingComputerApp(appRoot);
}
