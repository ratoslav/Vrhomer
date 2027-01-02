import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import { clamp, haversineMeters, lerp } from './geo';
import type { GeoPoint } from '../types';

interface BarometerPluginInterface {
  isAvailable(): Promise<{ available: boolean; sensorName?: string; vendor?: string }>;
  start(): Promise<{ started: boolean; sensorName?: string }>;
  stop(): Promise<{ stopped: boolean }>;
  setKeepScreenOn(options: { enabled: boolean }): Promise<{ enabled: boolean }>;
  addListener(
    eventName: 'pressure',
    listenerFunc: (data: {
      pressureHpa: number;
      altitudeM: number;
      timestampMs: number;
    }) => void
  ): Promise<PluginListenerHandle>;
}

const BarometerPlugin = registerPlugin<BarometerPluginInterface>('Barometer');

export async function setNativeKeepScreenOn(enabled: boolean): Promise<boolean> {
  if (!Capacitor.isNativePlatform()) return false;
  try {
    await BarometerPlugin.setKeepScreenOn({ enabled });
    return true;
  } catch {
    return false;
  }
}

export interface BarometerState {
  nativePlatform: boolean;
  available: boolean;
  active: boolean;
  enabled: boolean;
  sensorName: string | null;
  pressureHpa: number | null;
  lastBaroGradePct: number | null;
}

interface BaroDistSample {
  cumDistM: number;
  altM: number;
  tsMs: number;
}

/**
 * Garmin-slog fuzija barometra (Android Sensor.TYPE_PRESSURE) + LiDAR DMR:
 * - Barometer meri relativno spremembo višine Δh z ločljivostjo ~0,05 m (brez GPS višinskega šuma!).
 * - Trenutni naklon v živo računa iz 35 m drsečega okna razdalje (GPS) in Δh (barometer).
 * - Pri mirovanju (< 3,5 km/h) uporablja 100 % LiDAR naklon, med vožnjo (> 7 km/h) pa 85 % Barometer + 15 % LiDAR.
 * - V spletnem brskalniku (PWA) se samodejno izklopi brez napak in deluje 100 % LiDAR.
 */
export class BarometerManager {
  private nativePlatform = Capacitor.isNativePlatform();
  private available = false;
  private active = false;
  private enabled = true;
  private sensorName: string | null = null;
  private pressureHpa: number | null = null;
  private lastAltM: number | null = null;
  private lastReadingMs = 0;

  private listener: PluginListenerHandle | null = null;
  private lastGpsPt: GeoPoint | null = null;
  private cumDistM = 0;
  private ring: BaroDistSample[] = [];
  private smoothBaroGrade: number | null = null;

  private onChange?: (state: BarometerState) => void;

  constructor(onChange?: (state: BarometerState) => void) {
    this.onChange = onChange;
  }

  async init(enabled: boolean): Promise<void> {
    this.enabled = enabled;
    if (!this.nativePlatform) {
      this.available = false;
      this.active = false;
      this.emit();
      return;
    }

    try {
      const info = await BarometerPlugin.isAvailable();
      this.available = Boolean(info.available);
      this.sensorName = info.sensorName ?? null;
      if (this.available && this.enabled) {
        await this.start();
      } else {
        this.emit();
      }
    } catch {
      this.available = false;
      this.active = false;
      this.emit();
    }
  }

  async setEnabled(enabled: boolean): Promise<void> {
    this.enabled = enabled;
    if (!this.nativePlatform || !this.available) {
      this.emit();
      return;
    }
    if (enabled) {
      await this.start();
    } else {
      await this.stop();
    }
  }

  private async start(): Promise<void> {
    if (this.active || !this.available) return;
    try {
      this.listener = await BarometerPlugin.addListener('pressure', (data) => {
        const now = data.timestampMs || Date.now();
        // Zavrni nemogoč tlačni skok (npr. sunek vetra / odpiranje vrat: > 4,5 m/s)
        if (this.lastAltM !== null && this.lastReadingMs > 0) {
          const dtSec = Math.max(0.15, (now - this.lastReadingMs) / 1000);
          const rate = Math.abs(data.altitudeM - this.lastAltM) / dtSec;
          if (rate > 4.5) return;
        }
        this.pressureHpa = data.pressureHpa;
        this.lastAltM = data.altitudeM;
        this.lastReadingMs = now;
      });
      await BarometerPlugin.start();
      this.active = true;
      this.emit();
    } catch {
      this.active = false;
      this.emit();
    }
  }

  private async stop(): Promise<void> {
    if (this.listener) {
      try {
        await this.listener.remove();
      } catch {
        // tiho
      }
      this.listener = null;
    }
    if (this.active) {
      try {
        await BarometerPlugin.stop();
      } catch {
        // tiho
      }
    }
    this.active = false;
    this.ring = [];
    this.smoothBaroGrade = null;
    this.emit();
  }

  /**
   * Pokliči ob vsakem novem GPS popravku: poveže prevoženo horizontalno razdaljo z relativno baro višino.
   */
  recordGpsStep(
    lat: number,
    lon: number,
    speedKmh: number,
    accuracyMeters: number
  ): void {
    if (!this.active || !this.enabled || this.lastAltM === null) return;
    const now = Date.now();
    if (now - this.lastReadingMs > 3500) return;
    if (accuracyMeters > 38) return;

    const pt: GeoPoint = { lat, lon };
    if (!this.lastGpsPt) {
      this.lastGpsPt = pt;
      this.ring = [{ cumDistM: 0, altM: this.lastAltM, tsMs: now }];
      return;
    }

    const stepM = haversineMeters(this.lastGpsPt, pt);
    if (stepM < 1.5 || speedKmh < 1.8) return;
    if (stepM > 120) {
      // Večji GPS preskok (npr. izhod iz predora) -> ponastavi drseče okno
      this.lastGpsPt = pt;
      this.cumDistM = 0;
      this.ring = [{ cumDistM: 0, altM: this.lastAltM, tsMs: now }];
      this.smoothBaroGrade = null;
      return;
    }

    this.lastGpsPt = pt;
    this.cumDistM += stepM;
    this.ring.push({ cumDistM: this.cumDistM, altM: this.lastAltM, tsMs: now });

    // Ohrani zadnjih ~140 m oz. največ 80 vzorcev
    while (
      this.ring.length > 2 &&
      (this.cumDistM - this.ring[0].cumDistM > 140 || this.ring.length > 80)
    ) {
      this.ring.shift();
    }
  }

  private computeRawBaroGrade(windowMeters = 35): number | null {
    if (!this.active || !this.enabled || this.ring.length < 2) return null;
    const newest = this.ring[this.ring.length - 1];
    const oldest = this.ring[0];
    if (Date.now() - newest.tsMs > 5000) return null;

    const availableDist = newest.cumDistM - oldest.cumDistM;
    if (availableDist < 20) return null;

    const targetDist = Math.max(oldest.cumDistM, newest.cumDistM - windowMeters);
    // Interpoliraj barometrično višino pri targetDist
    let prevAlt = oldest.altM;
    let prevTs = oldest.tsMs;
    for (let i = this.ring.length - 2; i >= 0; i--) {
      if (this.ring[i].cumDistM <= targetDist) {
        const a = this.ring[i];
        const b = this.ring[i + 1];
        const span = Math.max(1e-6, b.cumDistM - a.cumDistM);
        const t = clamp((targetDist - a.cumDistM) / span, 0, 1);
        prevAlt = lerp(a.altM, b.altM, t);
        prevTs = lerp(a.tsMs, b.tsMs, t);
        break;
      }
    }

    // Če je bil kolesar več kot 35 s skoraj na mestu, se lahko zračni tlak počasi premakne -> prezri
    if (newest.tsMs - prevTs > 35_000) return null;

    const spanM = newest.cumDistM - targetDist;
    if (spanM < 18) return null;
    const rawGrade = clamp(((newest.altM - prevAlt) / spanM) * 100, -25, 28);

    this.smoothBaroGrade =
      this.smoothBaroGrade === null
        ? rawGrade
        : this.smoothBaroGrade + 0.35 * (rawGrade - this.smoothBaroGrade);
    return this.smoothBaroGrade;
  }

  /**
   * Združi barometrični naklon v živo z LiDAR naklonom ceste/poti.
   */
  fuseGrade(
    lidarGradePct: number,
    speedKmh: number,
    hasLidarRoad = true
  ): { gradePct: number; usedBarometer: boolean } {
    const baro = this.computeRawBaroGrade(35);
    if (baro === null || speedKmh < 3.5) {
      return { gradePct: lidarGradePct, usedBarometer: false };
    }

    const maxBaroWeight = hasLidarRoad ? 0.85 : 1.0;
    const speedFactor = clamp((speedKmh - 3.5) / 3.5, 0, 1);
    const wBaro = maxBaroWeight * speedFactor;
    const fused = lidarGradePct * (1 - wBaro) + baro * wBaro;
    return { gradePct: fused, usedBarometer: wBaro >= 0.3 };
  }

  getState(): BarometerState {
    return {
      nativePlatform: this.nativePlatform,
      available: this.available,
      active: this.active,
      enabled: this.enabled,
      sensorName: this.sensorName,
      pressureHpa: this.pressureHpa,
      lastBaroGradePct: this.smoothBaroGrade,
    };
  }

  private emit(): void {
    this.onChange?.(this.getState());
  }
}
