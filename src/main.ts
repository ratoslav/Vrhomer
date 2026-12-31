import './styles.css';
import type {
  ActivePanel,
  AppSettings,
  ClimbSnapshot,
  DataMode,
  DownloadProgress,
  GpxRoute,
  InputSource,
  MapLayout,
  PlaceResult,
  RoadGraph,
  SavedGraphMeta,
} from './types';
import { createTestClimb } from './data/testClimb';
import {
  evaluateGpxPosition,
  evaluateGraphPosition,
  matchPositionToRoute,
} from './core/climbEngine';
import { parseGpx } from './core/gpxParser';
import {
  fetchSurroundingRoadGraph,
  type DownloadRadiusKm,
} from './core/overpass';
import { enrichNodesWithElevation } from './core/elevation';
import { calculateCyclingRoute, searchPlaces } from './core/routing';
import {
  deleteGraphFromDb,
  listSavedGraphs,
  loadGraphFromDb,
  saveGraphToDb,
} from './core/storage';
import { hydrateGraph } from './core/graph';
import { RideSimulator, type SimSpeedMultiplier } from './core/simulator';
import { GpsTracker, type GpsFix } from './core/gpsTracker';
import { HeartRateManager } from './core/heartRate';
import { WakeLockManager } from './core/wakeLock';
import { formatDistanceShort, formatSlNumber } from './core/geo';
import { HudView } from './ui/hud';

const SETTINGS_KEY = 'vrhomer-settings-v1';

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
            : 75,
        useSimulatedHr:
          typeof parsed.useSimulatedHr === 'boolean' ? parsed.useSimulatedHr : true,
        autoWakeLock:
          typeof parsed.autoWakeLock === 'boolean' ? parsed.autoWakeLock : true,
        mapLayout:
          parsed.mapLayout && MAP_LAYOUT_ORDER.includes(parsed.mapLayout)
            ? parsed.mapLayout
            : 'off',
        navEnabled: typeof parsed.navEnabled === 'boolean' ? parsed.navEnabled : true,
        mapHeadingUp:
          typeof parsed.mapHeadingUp === 'boolean' ? parsed.mapHeadingUp : true,
        mapTilesEnabled:
          typeof parsed.mapTilesEnabled === 'boolean' ? parsed.mapTilesEnabled : true,
      };
    }
  } catch {
    // uporabi privzeto
  }
  return {
    maxHr: 190,
    gpxSmoothWindowMeters: 75,
    useSimulatedHr: true,
    autoWakeLock: true,
    mapLayout: 'off',
    navEnabled: true,
    mapHeadingUp: true,
    mapTilesEnabled: true,
  };
}

function saveSettings(settings: AppSettings): void {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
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
  private mode: DataMode = 'test';
  private inputSource: InputSource = 'sim';
  private activePanel: ActivePanel = 'ride';

  private testInfo = createTestClimb();
  private gpxRoute: GpxRoute | null = null;
  private gpxRawXml: string | null = null;
  private gpxFileName = '';
  private localGraph: RoadGraph | null = null;
  private savedGraphs: SavedGraphMeta[] = [];

  private simulator = new RideSimulator();
  private gps: GpsTracker;
  private hr: HeartRateManager;
  private wakeLock: WakeLockManager;
  private hud: HudView;

  private lastSnapshot: ClimbSnapshot | null = null;
  private lastGpsFix: GpsFix | null = null;
  private lastMatchedEdgeId: string | undefined;
  private lastTickTime = performance.now();
  private lastDrawerRefresh = 0;

  private downloadRadiusKm: DownloadRadiusKm = 50;
  private downloadCenterLat = 46.0569; // Ljubljana (privzeto, če GPS ni na voljo)
  private downloadCenterLon = 14.5058;
  private downloadAbort: AbortController | null = null;
  private downloadProgress: DownloadProgress = {
    phase: 'idle',
    message: '',
    percent: 0,
  };

  private gpxError: string | null = null;
  private gpsError: string | null = null;

  // Stanje zavihka Cilj / Pot (A → B navigacija)
  private routeStartQuery = 'Polhov Gradec';
  private routeEndQuery = '';
  private routeStartPlace: PlaceResult | null = {
    name: 'Polhov Gradec',
    subtitle: 'Privzeto izhodišče',
    lat: 46.0642,
    lon: 14.3119,
  };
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
    this.simulator.setModeTest(this.testInfo.graph, this.testInfo.startNodeId);
    // Začni rahlo pred prvim klancem, da je profil takoj bogat in čitljiv.
    this.simulator.setProgressDistance(250);

    this.hr = new HeartRateManager(() => {
      // posodobitve gredo prek glavne zanke
    });
    this.hr.setMaxHr(this.settings.maxHr);
    this.hr.setUseSimulated(this.settings.useSimulatedHr);

    this.gps = new GpsTracker(
      (fix) => {
        this.gpsError = null;
        this.lastGpsFix = fix;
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
      onBranchSelect: (nodeId, edgeId) => {
        this.simulator.selectBranchTurn(nodeId, edgeId);
        this.hud.showToast('Smer na odcepu nastavljena');
        this.evaluateAndRender();
      },
      onQuickTogglePlay: () => {
        const playing = this.simulator.togglePlay();
        this.hud.showToast(playing ? 'Simulacija teče' : 'Simulacija v pavzi');
        if (this.activePanel === 'sim') this.renderDrawer();
      },
      onQuickNextClimb: () => {
        const label = this.simulator.jumpToNextClimb();
        if (label) this.hud.showToast(`Skok: ${label}`);
        this.evaluateAndRender();
      },
      onCycleMapLayout: () => {
        const idx = MAP_LAYOUT_ORDER.indexOf(this.settings.mapLayout);
        const next = MAP_LAYOUT_ORDER[(idx + 1) % MAP_LAYOUT_ORDER.length];
        this.setMapLayout(next);
      },
      onToggleHeadingUp: () => {
        this.settings.mapHeadingUp = !this.settings.mapHeadingUp;
        saveSettings(this.settings);
        this.hud.setMapOptions(this.settings.mapHeadingUp, this.settings.mapTilesEnabled);
        this.hud.showToast(
          this.settings.mapHeadingUp ? 'Zemljevid: smer vožnje' : 'Zemljevid: sever zgoraj'
        );
      },
    });

    this.hud.setMapLayout(this.settings.mapLayout);
    this.hud.setMapOptions(this.settings.mapHeadingUp, this.settings.mapTilesEnabled);

    this.hud.setWakeLockStatus(false, this.wakeLock.isSupported());
    if (this.settings.autoWakeLock) {
      void this.wakeLock.enable();
    }

    // Ob prvem dotiku poskusi aktivirati Wake Lock, če ga je brskalnik blokiral pred interakcijo.
    document.addEventListener(
      'pointerdown',
      () => {
        if (this.settings.autoWakeLock && !this.wakeLock.isActive()) {
          void this.wakeLock.enable();
        }
      },
      { once: true }
    );

    void this.refreshSavedGraphs();
    this.registerServiceWorker();
    this.evaluateAndRender();
    requestAnimationFrame((t) => this.loop(t));
  }

  private setMapLayout(layout: MapLayout): void {
    this.settings.mapLayout = layout;
    saveSettings(this.settings);
    this.hud.setMapLayout(layout);
    this.hud.showToast(MAP_LAYOUT_NAMES[layout]);
    this.evaluateAndRender();
    if (this.activePanel === 'sim') this.renderDrawer();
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

  private async refreshSavedGraphs(): Promise<void> {
    try {
      this.savedGraphs = await listSavedGraphs();
      if (this.activePanel === 'download') {
        this.renderDrawer();
      }
    } catch {
      // IndexedDB morda ni dostopen v zasebnem oknu
    }
  }

  private getActiveRouteLabel(): string {
    if (this.mode === 'test') return 'Testni klanec';
    if (this.mode === 'gpx') {
      if (this.gpxRoute?.sourceKind === 'routed') return 'Navigacija';
      if (this.gpxRoute?.sourceKind === 'offline-routed') return 'Offline pot';
      return this.gpxRoute ? 'GPX ruta' : 'GPX';
    }
    return this.localGraph ? `Offline ${this.localGraph.radiusKm} km` : 'Offline';
  }

  private openPanel(panel: ActivePanel): void {
    this.activePanel = this.activePanel === panel && panel !== 'ride' ? 'ride' : panel;
    this.hud.setActivePanel(this.activePanel);
    if (this.activePanel !== 'ride') {
      this.renderDrawer();
    }
  }

  private setInputSource(source: InputSource): void {
    this.inputSource = source;
    if (source === 'gps') {
      this.simulator.setPlaying(false);
      this.gps.start();
      this.hud.showToast('GPS sledenje vklopljeno');
    } else {
      this.gps.stop();
      this.hud.showToast('Simulator vklopljen');
    }
    this.renderDrawer();
  }

  private activateTestMode(): void {
    this.mode = 'test';
    this.inputSource = 'sim';
    this.gps.stop();
    this.lastMatchedEdgeId = undefined;
    this.simulator.setModeTest(this.testInfo.graph, this.testInfo.startNodeId);
    this.simulator.setProgressDistance(250);
    this.hud.showToast('Naložen vgrajen razvejan klanec');
    this.evaluateAndRender();
    if (this.activePanel !== 'ride') this.renderDrawer();
  }

  private loadGpxFromText(xmlText: string, fileName: string): void {
    this.gpxError = null;
    try {
      const route = parseGpx(xmlText, fileName, this.settings.gpxSmoothWindowMeters);
      this.gpxRawXml = xmlText;
      this.gpxFileName = fileName;
      this.gpxRoute = route;
      this.mode = 'gpx';
      this.inputSource = 'sim';
      this.gps.stop();
      this.simulator.setModeGpx(route);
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

  private async handleDownloadArea(): Promise<void> {
    if (this.downloadAbort) return;
    this.downloadAbort = new AbortController();

    this.downloadProgress = {
      phase: 'roads',
      message: `Prenašam ceste v radiju ${this.downloadRadiusKm} km…`,
      percent: 8,
    };
    this.renderDrawer();

    try {
      const rawGraph = await fetchSurroundingRoadGraph({
        centerLat: this.downloadCenterLat,
        centerLon: this.downloadCenterLon,
        radiusKm: this.downloadRadiusKm,
        signal: this.downloadAbort.signal,
      });

      this.downloadProgress = {
        phase: 'elevation',
        message: `Dodajam višine 0 % (${rawGraph.nodes.length} vozlišč)…`,
        percent: 20,
      };
      this.renderDrawer();

      await enrichNodesWithElevation(
        rawGraph.nodes,
        (elePct, done, total) => {
          const overall = 20 + Math.round(elePct * 0.7);
          this.downloadProgress = {
            phase: 'elevation',
            message: `Dodajam višine ${elePct} % (${done}/${total})…`,
            percent: overall,
          };
          this.renderDrawer();
        },
        this.downloadAbort.signal
      );

      this.downloadProgress = {
        phase: 'saving',
        message: 'Shranjujem graf lokalno v IndexedDB…',
        percent: 94,
      };
      this.renderDrawer();

      await saveGraphToDb(rawGraph);
      await this.refreshSavedGraphs();

      this.localGraph = hydrateGraph(rawGraph);
      this.mode = 'local';
      this.lastMatchedEdgeId = undefined;
      this.simulator.setModeLocal(this.localGraph);

      this.downloadProgress = {
        phase: 'done',
        message: `Pripravljeno 100 % offline (${rawGraph.nodes.length} vozlišč, ${rawGraph.edges.length} povezav).`,
        percent: 100,
      };
      this.hud.showToast('Cestni graf shranjen za offline uporabo!');
      this.evaluateAndRender();
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : 'Prenos okolice ni uspel.';
      this.downloadProgress = {
        phase: 'error',
        message: msg,
        percent: 0,
      };
      this.hud.showToast(msg);
    } finally {
      this.downloadAbort = null;
      this.renderDrawer();
    }
  }

  private async activateSavedGraph(id: string): Promise<void> {
    try {
      const serialized = await loadGraphFromDb(id);
      if (!serialized) {
        this.hud.showToast('Shranjenega grafa ni bilo mogoče najti.');
        return;
      }
      this.localGraph = hydrateGraph(serialized);
      this.mode = 'local';
      this.lastMatchedEdgeId = undefined;
      this.simulator.setModeLocal(this.localGraph);
      this.hud.showToast(`Offline graf naložen (${serialized.radiusKm} km)`);
      this.evaluateAndRender();
      this.renderDrawer();
    } catch {
      this.hud.showToast('Napaka pri branju grafa iz IndexedDB.');
    }
  }

  private evaluateAndRender(): void {
    let snap: ClimbSnapshot | null = null;

    if (this.inputSource === 'sim') {
      if (this.mode === 'test') {
        const pose = this.simulator.getGraphPose();
        if (pose) {
          snap = evaluateGraphPosition(this.testInfo.graph, 'test', {
            lat: pose.lat,
            lon: pose.lon,
            headingDeg: pose.headingDeg,
            speedKmh: this.simulator.getSpeedKmh(),
            preferredTurns: this.simulator.preferredTurns,
            preferredEdgeId: pose.edgeId,
            progressDistMeters: this.simulator.getProgressDistance(),
            totalRouteDistMeters: this.simulator.getTotalDistance(),
          });
        }
      } else if (this.mode === 'local' && this.localGraph) {
        const pose = this.simulator.getGraphPose();
        if (pose) {
          snap = evaluateGraphPosition(this.localGraph, 'local', {
            lat: pose.lat,
            lon: pose.lon,
            headingDeg: pose.headingDeg,
            speedKmh: this.simulator.getSpeedKmh(),
            preferredTurns: this.simulator.preferredTurns,
            preferredEdgeId: pose.edgeId,
            progressDistMeters: this.simulator.getProgressDistance(),
            totalRouteDistMeters: this.simulator.getTotalDistance(),
          });
        }
      } else if (this.mode === 'gpx' && this.gpxRoute) {
        snap = evaluateGpxPosition(
          this.gpxRoute,
          this.simulator.getProgressDistance(),
          this.simulator.getSpeedKmh()
        );
      }
    } else if (this.inputSource === 'gps' && this.lastGpsFix) {
      if (this.mode === 'gpx' && this.gpxRoute) {
        const matched = matchPositionToRoute(
          this.gpxRoute,
          this.lastGpsFix.lat,
          this.lastGpsFix.lon
        );
        snap = evaluateGpxPosition(
          this.gpxRoute,
          matched.distMeters,
          this.lastGpsFix.speedKmh
        );
        snap.lateralDistMeters = matched.lateralDistMeters;
        snap.offRoute = matched.lateralDistMeters > 80;
      } else {
        const targetGraph =
          this.mode === 'local' && this.localGraph
            ? this.localGraph
            : this.testInfo.graph;
        const gMode: 'test' | 'local' =
          this.mode === 'local' && this.localGraph ? 'local' : 'test';
        snap = evaluateGraphPosition(targetGraph, gMode, {
          lat: this.lastGpsFix.lat,
          lon: this.lastGpsFix.lon,
          headingDeg: this.lastGpsFix.headingDeg,
          speedKmh: this.lastGpsFix.speedKmh,
          preferredTurns: this.simulator.preferredTurns,
          preferredEdgeId: this.lastMatchedEdgeId,
        });
        if (snap?.matchedEdgeId) {
          this.lastMatchedEdgeId = snap.matchedEdgeId;
        }
      }
    }

    this.lastSnapshot = snap;
    const activeGraph =
      this.mode === 'local' && this.localGraph
        ? this.localGraph
        : this.mode === 'test'
          ? this.testInfo.graph
          : null;
    this.hud.update(snap, this.hr.getState(), {
      mode: this.mode,
      inputSource: this.inputSource,
      isPlaying: this.simulator.isPlaying(),
      simMultiplier: this.simulator.getMultiplier(),
      routeLabel: this.getActiveRouteLabel(),
      maxHr: this.settings.maxHr,
      mapLayout: this.settings.mapLayout,
      navEnabled: this.settings.navEnabled,
      activeGraph,
      activeGpx: this.mode === 'gpx' ? this.gpxRoute : null,
    });
  }

  private loop(now: number): void {
    const dt = Math.min(0.15, (now - this.lastTickTime) / 1000);
    this.lastTickTime = now;

    if (this.inputSource === 'sim') {
      this.simulator.step(dt, this.lastSnapshot?.currentGradePct ?? 0);
      this.hr.updateSimulatedBpm(this.simulator.getSimulatedHrBpm());
    } else {
      // Če BLE ni povezan v GPS načinu, rahlo simuliraj HR glede na naklon, če je opcija vklopljena.
      const g = this.lastSnapshot?.currentGradePct ?? 0;
      const estHr = Math.min(188, Math.max(98, 122 + g * 5.2));
      this.hr.updateSimulatedBpm(estHr);
    }

    this.evaluateAndRender();

    // Med predvajanjem osveži drsnik v odprtem predalu simulatorja.
    if (this.activePanel === 'sim' && this.simulator.isPlaying() && now - this.lastDrawerRefresh > 120) {
      this.lastDrawerRefresh = now;
      const slider = this.hud
        .getDrawerElement()
        .querySelector<HTMLInputElement>('#sim-scrub');
      const label = this.hud
        .getDrawerElement()
        .querySelector<HTMLElement>('#sim-scrub-label');
      const total = this.simulator.getTotalDistance();
      const prog = this.simulator.getProgressDistance();
      if (slider && total > 0) {
        slider.value = String(Math.round((prog / total) * 1000));
      }
      if (label) {
        label.textContent = `${formatSlNumber(prog / 1000, 2)} / ${formatSlNumber(total / 1000, 2)} km`;
      }
    }

    requestAnimationFrame((t) => this.loop(t));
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
      const bias =
        this.lastGpsFix
          ? { lat: this.lastGpsFix.lat, lon: this.lastGpsFix.lon }
          : this.routeStartPlace
            ? { lat: this.routeStartPlace.lat, lon: this.routeStartPlace.lon }
            : { lat: 46.0569, lon: 14.5058 };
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
      message: 'Iščem kolesarsko pot…',
      percent: 10,
    };
    this.renderDrawer();

    try {
      const route = await calculateCyclingRoute({
        start: this.routeStartPlace,
        end: this.routeEndPlace,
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
      this.simulator.setModeGpx(route);

      // Samodejno odpri večji zemljevid, če je bil prej izklopljen.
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
    } else if (this.activePanel === 'sim') {
      this.renderSimPanel(drawer);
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
              <button class="btn" data-route-jump-climb="${c.index}" type="button">Skoči</button>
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
        <div class="panel-section-title">Začetek poti</div>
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
          <input class="text-input" id="route-end-input" type="text" placeholder="npr. Katarina nad Ljubljano, Bled, Vršič…" value="${this.routeEndQuery}" />
          <button class="route-mini-btn" id="route-end-search" type="button">Išči</button>
        </div>
        <div class="selected-place-tag ${this.routeEndPlace ? '' : 'missing'}">
          <span>${this.routeEndPlace ? `⚑ ${this.routeEndPlace.name}` : 'Vpiši cilj in izberi s seznama'}</span>
        </div>

        <div id="route-search-results-slot"></div>

        <div class="btn-row" style="margin-top:4px">
          <button class="btn green" id="route-calc-btn" type="button" ${
            busy || !this.routeStartPlace || !this.routeEndPlace ? 'disabled' : ''
          }>Izračunaj kolesarsko pot</button>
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
            : `<div class="status-note">Iskanje uporablja OpenStreetMap (brez API ključa). Višine doda Open-Meteo; brez interneta uporabi preneseni offline graf iz zavihka Okolica.</div>`
        }
      </div>

      ${
        activeRouted
          ? `
        <div class="panel-section">
          <div class="panel-section-title">Aktivna navigirana pot</div>
          <div class="list-item-title">${activeRouted.name}</div>
          <div class="list-item-sub tabular">
            ${formatSlNumber(activeRouted.totalDist / 1000, 1)} km · +${Math.round(activeRouted.totalGain)} m · ${
              activeRouted.turnSteps?.length
                ? `${activeRouted.turnSteps.length} zavojev`
                : formatClimbCount(activeRouted.climbs.length)
            }
          </div>
          <div class="btn-row" style="margin-top:4px">
            <button class="btn primary" id="route-go-btn" type="button">Prikaži na zemljevidu</button>
            <button class="btn green" id="route-sim-start-btn" type="button">▶ Simuliraj pot</button>
          </div>
          <div class="list-stack" style="margin-top:6px">${climbsHtml}</div>
        </div>`
          : ''
      }
    `;

    drawer.querySelector('#drawer-close')?.addEventListener('click', () => this.openPanel('ride'));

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

    drawer.querySelector('#route-sim-start-btn')?.addEventListener('click', () => {
      this.inputSource = 'sim';
      this.simulator.setPlaying(true);
      this.openPanel('ride');
    });

    drawer.querySelectorAll<HTMLButtonElement>('[data-route-jump-climb]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.dataset.routeJumpClimb);
        this.mode = 'gpx';
        this.inputSource = 'sim';
        this.simulator.jumpToGpxClimb(idx);
        this.hud.showToast(`Skok na Klanec ${idx}`);
        this.evaluateAndRender();
        this.openPanel('ride');
      });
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
                <button class="btn" data-jump-climb="${c.index}" type="button">Skoči</button>
              </div>`
            )
            .join('')
        : `<div class="status-note">Na tej ruti ni zaznanih klancev (pogoj: ≥ 30 m vzpona in povp. naklon &gt; 3 %).</div>`
      : `<div class="status-note">Naložite .gpx datoteko za samodejno glajenje višine in zaznavo klancev.</div>`;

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

    drawer.querySelectorAll<HTMLButtonElement>('[data-jump-climb]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.dataset.jumpClimb);
        this.mode = 'gpx';
        this.inputSource = 'sim';
        this.simulator.jumpToGpxClimb(idx);
        this.hud.showToast(`Skok na Klanec ${idx}`);
        this.evaluateAndRender();
        this.openPanel('ride');
      });
    });
  }

  private renderDownloadPanel(drawer: HTMLElement): void {
    const busy =
      this.downloadProgress.phase === 'roads' ||
      this.downloadProgress.phase === 'elevation' ||
      this.downloadProgress.phase === 'saving';

    const savedHtml =
      this.savedGraphs.length > 0
        ? this.savedGraphs
            .map(
              (g) => `
              <div class="list-item">
                <div class="list-item-info">
                  <div class="list-item-title">${g.name}</div>
                  <div class="list-item-sub tabular">${g.nodeCount} vozlišč · ${g.edgeCount} odsekov · offline</div>
                </div>
                <button class="btn" data-load-graph="${g.id}" type="button">Uporabi</button>
                <button class="btn danger" data-del-graph="${g.id}" type="button" title="Izbriši">✕</button>
              </div>`
            )
            .join('')
        : `<div class="status-note">Še ni shranjenih offline grafov.</div>`;

    drawer.innerHTML = `
      <div class="drawer-header">
        <h2 class="drawer-title">Prenesi ceste v okolici</h2>
        <button class="icon-btn" id="drawer-close" type="button" aria-label="Zapri">×</button>
      </div>

      <div class="panel-section">
        <div class="panel-section-title">Izberi radij prenosa</div>
        <div class="seg-group cols-3">
          ${([50, 100, 200] as const)
            .map(
              (r) =>
                `<button class="seg-btn ${this.downloadRadiusKm === r ? 'active' : ''}" data-radius="${r}" type="button">${r} km</button>`
            )
            .join('')}
        </div>
        <div class="status-note">${
          this.downloadRadiusKm === 50
            ? '50 km: glavne, regionalne in lokalne (tertiary) ceste.'
            : this.downloadRadiusKm === 100
              ? '100 km: glavne in regionalne ceste.'
              : '200 km: glavne cestne povezave.'
        }</div>

        <div class="panel-section-title" style="margin-top:4px">Središčna točka (lat, lon)</div>
        <div class="coord-grid">
          <input class="text-input" id="dl-lat" type="number" step="0.0001" value="${this.downloadCenterLat.toFixed(4)}" aria-label="Zemljepisna širina" />
          <input class="text-input" id="dl-lon" type="number" step="0.0001" value="${this.downloadCenterLon.toFixed(4)}" aria-label="Zemljepisna dolžina" />
        </div>
        <div class="btn-row">
          <button class="btn" id="dl-use-gps" type="button">Uporabi GPS lokacijo</button>
          <button class="btn primary" id="dl-start-btn" type="button" ${busy ? 'disabled' : ''}>Prenesi ceste v okolici</button>
        </div>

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
            : `<div class="status-note">Overpass API prenese ceste in križišča, Open-Meteo v paketih doda višine, rezultat pa se shrani v IndexedDB (100 % offline).</div>`
        }
      </div>

      <div class="panel-section">
        <div class="panel-section-title">Shranjeni offline grafi (IndexedDB)</div>
        <div class="list-stack">${savedHtml}</div>
      </div>
    `;

    drawer.querySelector('#drawer-close')?.addEventListener('click', () => this.openPanel('ride'));

    drawer.querySelectorAll<HTMLButtonElement>('[data-radius]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.downloadRadiusKm = Number(btn.dataset.radius) as DownloadRadiusKm;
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
        this.hud.showToast('Središče nastavljeno na GPS lokacijo');
        this.renderDrawer();
      } catch (err) {
        this.hud.showToast(
          err instanceof Error ? err.message : 'GPS lokacija ni na voljo.'
        );
      }
    });

    drawer.querySelector('#dl-start-btn')?.addEventListener('click', () => {
      void this.handleDownloadArea();
    });

    drawer.querySelector('#dl-cancel-btn')?.addEventListener('click', () => {
      this.downloadAbort?.abort();
    });

    drawer.querySelectorAll<HTMLButtonElement>('[data-load-graph]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.loadGraph;
        if (id) void this.activateSavedGraph(id);
      });
    });

    drawer.querySelectorAll<HTMLButtonElement>('[data-del-graph]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.delGraph;
        if (!id) return;
        await deleteGraphFromDb(id);
        await this.refreshSavedGraphs();
        this.hud.showToast('Offline graf izbrisan');
      });
    });
  }

  private renderSimPanel(drawer: HTMLElement): void {
    const total = this.simulator.getTotalDistance();
    const prog = this.simulator.getProgressDistance();
    const ratio = total > 0 ? Math.round((prog / total) * 1000) : 0;
    const hrState = this.hr.getState();
    const j = this.lastSnapshot?.upcomingJunction;

    drawer.innerHTML = `
      <div class="drawer-header">
        <h2 class="drawer-title">Simulator in nastavitve</h2>
        <button class="icon-btn" id="drawer-close" type="button" aria-label="Zapri">×</button>
      </div>

      <div class="panel-section">
        <div class="panel-section-title">Vir položaja in podatkov</div>
        <div class="seg-group cols-2">
          <button class="seg-btn ${this.inputSource === 'sim' ? 'active' : ''}" id="src-sim" type="button">Simulator</button>
          <button class="seg-btn ${this.inputSource === 'gps' ? 'active' : ''}" id="src-gps" type="button">V živo (GPS)</button>
        </div>
        ${this.gpsError ? `<div class="status-note error">${this.gpsError}</div>` : ''}
        <div class="seg-group cols-3">
          <button class="seg-btn ${this.mode === 'test' ? 'active' : ''}" id="mode-test" type="button">Testni klanec</button>
          <button class="seg-btn ${this.mode === 'gpx' ? 'active' : ''}" id="mode-gpx" type="button" ${this.gpxRoute ? '' : 'disabled'}>GPX</button>
          <button class="seg-btn ${this.mode === 'local' ? 'active' : ''}" id="mode-local" type="button" ${this.localGraph ? '' : 'disabled'}>Offline</button>
        </div>
      </div>

      <div class="panel-section">
        <div class="panel-section-title">Kontrole simulatorja</div>
        <div class="btn-row">
          <button class="btn ${this.simulator.isPlaying() ? 'yellow' : 'green'}" id="sim-play-btn" type="button">
            ${this.simulator.isPlaying() ? '⏸ Pavza' : '▶ Predvajaj'}
          </button>
          <button class="btn" id="sim-next-climb" type="button">Skoči na naslednji klanec</button>
        </div>

        <div class="seg-group">
          ${([1, 2, 5, 10] as SimSpeedMultiplier[])
            .map(
              (m) =>
                `<button class="seg-btn ${this.simulator.getMultiplier() === m ? 'active' : ''}" data-mult="${m}" type="button">${m}×</button>`
            )
            .join('')}
        </div>

        <div class="field-row">
          <span>Pozicija na ruti</span>
          <strong class="tabular" id="sim-scrub-label">${formatSlNumber(prog / 1000, 2)} / ${formatSlNumber(total / 1000, 2)} km</strong>
        </div>
        <input class="range-input" id="sim-scrub" type="range" min="0" max="1000" value="${ratio}" />

        ${
          j && (this.mode === 'test' || this.mode === 'local')
            ? `
          <div class="panel-section-title" style="margin-top:4px">Prihajajoči odcep (${formatDistanceShort(j.distanceMeters)})</div>
          <div class="btn-row">
            <button class="btn ${j.mainOption.isSelected ? 'green' : ''}" data-panel-branch-node="${j.nodeId}" data-panel-branch-edge="${j.mainOption.edgeId}" type="button">
              ${j.mainOption.turnDirection === 'left' ? '↰' : j.mainOption.turnDirection === 'right' ? '↱' : '↑'} ${j.mainOption.label}
            </button>
            ${
              j.altOptions[0]
                ? `<button class="btn ${j.altOptions[0].isDescent ? 'danger' : ''}" data-panel-branch-node="${j.nodeId}" data-panel-branch-edge="${j.altOptions[0].edgeId}" type="button">
                    ${j.altOptions[0].turnDirection === 'left' ? '↰' : j.altOptions[0].turnDirection === 'right' ? '↱' : '↑'} ${j.altOptions[0].isDescent ? 'Zavij dol' : j.altOptions[0].label}
                  </button>`
                : ''
            }
          </div>`
            : ''
        }
      </div>

      <div class="panel-section">
        <div class="panel-section-title">Zemljevid in navigacija</div>
        <div class="seg-group">
          ${MAP_LAYOUT_ORDER.map(
            (l) =>
              `<button class="seg-btn ${this.settings.mapLayout === l ? 'active' : ''}" data-map-layout="${l}" type="button">${
                l === 'off' ? 'Brez' : l === 'top' ? 'Zgoraj' : l === 'split' ? 'Večji' : 'Cel'
              }</button>`
          ).join('')}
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
          <button class="btn ${this.settings.useSimulatedHr ? 'green' : ''}" id="hr-sim-toggle" type="button">
            Sim. HR: ${this.settings.useSimulatedHr ? 'DA' : 'NE'}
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
        <div class="status-note">Vrhomer v1.4 · Aplikacija ne uporablja surove GPS višine (coords.altitude) za izračun naklona.</div>
      </div>
    `;

    drawer.querySelector('#drawer-close')?.addEventListener('click', () => this.openPanel('ride'));
    drawer.querySelector('#src-sim')?.addEventListener('click', () => this.setInputSource('sim'));
    drawer.querySelector('#src-gps')?.addEventListener('click', () => this.setInputSource('gps'));
    drawer.querySelector('#mode-test')?.addEventListener('click', () => this.activateTestMode());
    drawer.querySelector('#mode-gpx')?.addEventListener('click', () => {
      if (this.gpxRoute) {
        this.mode = 'gpx';
        this.simulator.setModeGpx(this.gpxRoute);
        this.evaluateAndRender();
        this.renderDrawer();
      }
    });
    drawer.querySelector('#mode-local')?.addEventListener('click', () => {
      if (this.localGraph) {
        this.mode = 'local';
        this.simulator.setModeLocal(this.localGraph);
        this.evaluateAndRender();
        this.renderDrawer();
      }
    });

    drawer.querySelector('#sim-play-btn')?.addEventListener('click', () => {
      this.inputSource = 'sim';
      this.simulator.togglePlay();
      this.renderDrawer();
    });
    drawer.querySelector('#sim-next-climb')?.addEventListener('click', () => {
      const label = this.simulator.jumpToNextClimb();
      if (label) this.hud.showToast(`Skok: ${label}`);
      this.evaluateAndRender();
      this.renderDrawer();
    });

    drawer.querySelectorAll<HTMLButtonElement>('[data-mult]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const m = Number(btn.dataset.mult) as SimSpeedMultiplier;
        this.simulator.setMultiplier(m);
        this.renderDrawer();
      });
    });

    const scrub = drawer.querySelector<HTMLInputElement>('#sim-scrub');
    scrub?.addEventListener('input', () => {
      this.inputSource = 'sim';
      this.simulator.setProgressRatio(Number(scrub.value) / 1000);
      this.evaluateAndRender();
      const label = drawer.querySelector<HTMLElement>('#sim-scrub-label');
      if (label) {
        label.textContent = `${formatSlNumber(this.simulator.getProgressDistance() / 1000, 2)} / ${formatSlNumber(this.simulator.getTotalDistance() / 1000, 2)} km`;
      }
    });

    drawer.querySelectorAll<HTMLButtonElement>('[data-panel-branch-edge]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const nodeId = btn.dataset.panelBranchNode;
        const edgeId = btn.dataset.panelBranchEdge;
        if (nodeId && edgeId) {
          this.simulator.selectBranchTurn(nodeId, edgeId);
          this.hud.showToast('Smer na odcepu nastavljena');
          this.evaluateAndRender();
          this.renderDrawer();
        }
      });
    });

    drawer.querySelectorAll<HTMLButtonElement>('[data-map-layout]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const layout = btn.dataset.mapLayout as MapLayout;
        if (layout) this.setMapLayout(layout);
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
      this.hud.setMapOptions(this.settings.mapHeadingUp, this.settings.mapTilesEnabled);
      this.renderDrawer();
    });

    drawer.querySelector('#map-tiles-toggle')?.addEventListener('click', () => {
      this.settings.mapTilesEnabled = !this.settings.mapTilesEnabled;
      saveSettings(this.settings);
      this.hud.setMapOptions(this.settings.mapHeadingUp, this.settings.mapTilesEnabled);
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

    drawer.querySelector('#hr-sim-toggle')?.addEventListener('click', () => {
      this.settings.useSimulatedHr = !this.settings.useSimulatedHr;
      this.hr.setUseSimulated(this.settings.useSimulatedHr);
      saveSettings(this.settings);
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
