import { bearingDeg } from './geo';

export interface GpsFix {
  lat: number;
  lon: number;
  speedKmh: number;
  headingDeg: number | null;
  accuracyMeters: number;
  timestamp: number;
}

/**
 * GPS sledilnik (BREZ barometra).
 * Namerno NE bere in NE uporablja `coords.altitude` za izračun naklona v živo.
 */
export class GpsTracker {
  private watchId: number | null = null;
  private lastFix: GpsFix | null = null;
  private onFix: (fix: GpsFix) => void;
  private onError: (message: string) => void;

  constructor(
    onFix: (fix: GpsFix) => void,
    onError: (message: string) => void
  ) {
    this.onFix = onFix;
    this.onError = onError;
  }

  isSupported(): boolean {
    return typeof navigator !== 'undefined' && 'geolocation' in navigator;
  }

  isRunning(): boolean {
    return this.watchId !== null;
  }

  start(): void {
    if (!this.isSupported()) {
      this.onError('Brskalnik ne podpira GPS lokacije (Geolocation API).');
      return;
    }
    if (this.watchId !== null) return;

    this.watchId = navigator.geolocation.watchPosition(
      (pos) => {
        const { latitude, longitude, speed, heading, accuracy } = pos.coords;

        let resolvedHeading: number | null =
          heading !== null && Number.isFinite(heading) ? heading : null;

        if (resolvedHeading === null && this.lastFix) {
          const dLat = Math.abs(latitude - this.lastFix.lat);
          const dLon = Math.abs(longitude - this.lastFix.lon);
          if (dLat > 0.00003 || dLon > 0.00003) {
            resolvedHeading = bearingDeg(
              { lat: this.lastFix.lat, lon: this.lastFix.lon },
              { lat: latitude, lon: longitude }
            );
          } else {
            resolvedHeading = this.lastFix.headingDeg;
          }
        }

        const speedKmh =
          speed !== null && Number.isFinite(speed) && speed >= 0
            ? speed * 3.6
            : 0;

        const fix: GpsFix = {
          lat: latitude,
          lon: longitude,
          speedKmh,
          headingDeg: resolvedHeading,
          accuracyMeters: accuracy ?? 0,
          timestamp: pos.timestamp,
        };
        this.lastFix = fix;
        this.onFix(fix);
      },
      (err) => {
        const msg =
          err.code === err.PERMISSION_DENIED
            ? 'Dostop do GPS lokacije je zavrnjen.'
            : err.code === err.POSITION_UNAVAILABLE
              ? 'GPS signal trenutno ni na voljo.'
              : 'Časovna omejitev pri pridobivanju GPS signala.';
        this.onError(msg);
      },
      {
        enableHighAccuracy: true,
        maximumAge: 1000,
        timeout: 12000,
      }
    );
  }

  stop(): void {
    if (this.watchId !== null && this.isSupported()) {
      navigator.geolocation.clearWatch(this.watchId);
      this.watchId = null;
    }
  }

  getLastFix(): GpsFix | null {
    return this.lastFix;
  }

  async getCurrentPositionOnce(): Promise<{ lat: number; lon: number }> {
    if (!this.isSupported()) {
      throw new Error('GPS lokacija ni podprta v tem brskalniku.');
    }
    return new Promise((resolve, reject) => {
      navigator.geolocation.getCurrentPosition(
        (pos) =>
          resolve({
            lat: pos.coords.latitude,
            lon: pos.coords.longitude,
          }),
        () => reject(new Error('Trenutne GPS lokacije ni bilo mogoče pridobiti.')),
        { enableHighAccuracy: true, timeout: 10000, maximumAge: 15000 }
      );
    });
  }
}
