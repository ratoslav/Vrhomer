import { Capacitor } from '@capacitor/core';
import { setNativeKeepScreenOn } from './barometer';

interface WakeLockSentinelLike {
  released: boolean;
  release(): Promise<void>;
  addEventListener(type: 'release', listener: () => void): void;
}

/**
 * Wake Lock API — prepreči ugašanje zaslona na krmilu med vožnjo.
 */
export class WakeLockManager {
  private sentinel: WakeLockSentinelLike | null = null;
  private nativeActive = false;
  private enabled = false;
  private onStatus: (active: boolean, supported: boolean) => void;

  constructor(onStatus: (active: boolean, supported: boolean) => void) {
    this.onStatus = onStatus;

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && this.enabled && !this.sentinel) {
        void this.acquire();
      }
    });
  }

  isSupported(): boolean {
    if (Capacitor.isNativePlatform()) return true;
    return typeof navigator !== 'undefined' && 'wakeLock' in navigator;
  }

  isActive(): boolean {
    if (Capacitor.isNativePlatform()) return this.nativeActive;
    return Boolean(this.sentinel && !this.sentinel.released);
  }

  async enable(): Promise<void> {
    this.enabled = true;
    await this.acquire();
  }

  async disable(): Promise<void> {
    this.enabled = false;
    if (Capacitor.isNativePlatform()) {
      await setNativeKeepScreenOn(false);
      this.nativeActive = false;
      this.onStatus(false, true);
      return;
    }
    if (this.sentinel) {
      try {
        await this.sentinel.release();
      } catch {
        // tiho prezri
      }
      this.sentinel = null;
    }
    this.onStatus(false, this.isSupported());
  }

  private async acquire(): Promise<void> {
    if (Capacitor.isNativePlatform()) {
      const ok = await setNativeKeepScreenOn(true);
      this.nativeActive = ok;
      this.onStatus(ok, true);
      return;
    }
    if (!('wakeLock' in navigator) || !navigator.wakeLock) {
      this.onStatus(false, false);
      return;
    }

    try {
      const sentinel = (await navigator.wakeLock.request('screen')) as unknown as WakeLockSentinelLike;
      this.sentinel = sentinel;
      sentinel.addEventListener('release', () => {
        this.sentinel = null;
        this.onStatus(false, true);
      });
      this.onStatus(true, true);
    } catch {
      this.onStatus(false, true);
    }
  }
}
