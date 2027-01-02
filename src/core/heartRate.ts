import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import type { HeartRateState } from '../types';
import { hrZoneInfo } from './geo';

const HR_SERVICE_UUID = 0x180d;
const HR_MEASUREMENT_UUID = 0x2a37;

interface BleHrPluginInterface {
  connect(): Promise<{ connected: boolean; deviceName?: string }>;
  disconnect(): Promise<{ disconnected: boolean }>;
  addListener(
    eventName: 'hrData',
    listenerFunc: (data: { bpm: number; deviceName?: string }) => void
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'hrDisconnected',
    listenerFunc: () => void
  ): Promise<PluginListenerHandle>;
}

const NativeBleHr = registerPlugin<BleHrPluginInterface>('BleHr');

interface BluetoothDeviceLike {
  name?: string;
  gatt?: {
    connected: boolean;
    connect(): Promise<{
      getPrimaryService(uuid: number): Promise<{
        getCharacteristic(uuid: number): Promise<{
          startNotifications(): Promise<void>;
          addEventListener(
            type: 'characteristicvaluechanged',
            listener: (event: Event) => void
          ): void;
        }>;
      }>;
    }>;
    disconnect(): void;
  };
  addEventListener(type: 'gattserverdisconnected', listener: () => void): void;
}

interface NavigatorWithBluetooth extends Navigator {
  bluetooth?: {
    requestDevice(options: {
      filters: Array<{ services: number[] }>;
      optionalServices?: number[];
    }): Promise<BluetoothDeviceLike>;
  };
}

/**
 * Web Bluetooth odjemalec za standardni prsni pas (`heart_rate` servis 0x180D).
 * Brez simuliranega utripa — prikazuje samo dejanski izmerjeni srčni utrip.
 */
export class HeartRateManager {
  private device: BluetoothDeviceLike | null = null;
  private nativeDataSub: PluginListenerHandle | null = null;
  private nativeDiscSub: PluginListenerHandle | null = null;
  private bpm = 0;
  private connected = false;
  private deviceName: string | null = null;
  private error: string | null = null;
  private maxHr = 190;
  private onChange: (state: HeartRateState) => void;

  constructor(onChange: (state: HeartRateState) => void) {
    this.onChange = onChange;
  }

  isSupported(): boolean {
    if (Capacitor.isNativePlatform()) return true;
    return typeof navigator !== 'undefined' && 'bluetooth' in navigator;
  }

  setMaxHr(maxHr: number): void {
    this.maxHr = Math.max(120, Math.min(230, maxHr));
    this.emit();
  }

  getState(): HeartRateState {
    const displayedBpm = this.connected ? this.bpm : 0;
    const z = hrZoneInfo(displayedBpm || 95, this.maxHr);
    return {
      bpm: displayedBpm,
      connected: this.connected,
      deviceName: this.deviceName,
      zone: z.zone,
      zoneLabel: displayedBpm > 0 ? z.label : 'Brez HR',
      zoneColor: displayedBpm > 0 ? z.color : '#475569',
      error: this.error,
    };
  }

  private emit(): void {
    this.onChange(this.getState());
  }

  async connect(): Promise<void> {
    this.error = null;

    // 1) Nativna Android APK aplikacija (Capacitor BleHr plugin — Android WebView nima navigator.bluetooth)
    if (Capacitor.isNativePlatform()) {
      try {
        await this.cleanupNativeSubs();
        this.nativeDataSub = await NativeBleHr.addListener('hrData', (data) => {
          if (data.bpm > 0 && data.bpm < 250) {
            this.bpm = data.bpm;
            if (data.deviceName) this.deviceName = data.deviceName;
            this.connected = true;
            this.emit();
          }
        });
        this.nativeDiscSub = await NativeBleHr.addListener('hrDisconnected', () => {
          this.connected = false;
          this.bpm = 0;
          this.deviceName = null;
          this.emit();
        });
        const res = await NativeBleHr.connect();
        this.connected = Boolean(res.connected);
        this.deviceName = res.deviceName ?? 'BLE HR pas';
        this.emit();
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Povezava z BLE pasom ni uspela.';
        this.error = msg;
        this.connected = false;
        await this.cleanupNativeSubs();
        this.emit();
      }
      return;
    }

    // 2) Spletni brskalnik (Web Bluetooth API)
    const nav = navigator as NavigatorWithBluetooth;
    if (!nav.bluetooth) {
      this.error = 'Web Bluetooth ni podprt v tem brskalniku (uporabite Chrome na Androidu ali Bluefy na iOS).';
      this.emit();
      return;
    }

    try {
      const device = await nav.bluetooth.requestDevice({
        filters: [{ services: [HR_SERVICE_UUID] }],
      });

      this.device = device;
      this.deviceName = device.name ?? 'BLE senzor HR';

      device.addEventListener('gattserverdisconnected', () => {
        this.connected = false;
        this.bpm = 0;
        this.deviceName = null;
        this.emit();
      });

      const server = await device.gatt?.connect();
      if (!server) throw new Error('Povezava GATT ni uspela.');

      const service = await server.getPrimaryService(HR_SERVICE_UUID);
      const characteristic = await service.getCharacteristic(HR_MEASUREMENT_UUID);

      await characteristic.startNotifications();
      characteristic.addEventListener('characteristicvaluechanged', (ev) => {
        const target = ev.target as { value?: DataView };
        if (!target.value) return;
        const parsed = this.parseMeasurement(target.value);
        if (parsed > 0 && parsed < 250) {
          this.bpm = parsed;
          this.emit();
        }
      });

      this.connected = true;
      this.emit();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Povezava z BLE pasom ni uspela.';
      if (!/cancelled|canceled/i.test(msg)) {
        this.error = msg;
      }
      this.connected = false;
      this.emit();
    }
  }

  disconnect(): void {
    if (Capacitor.isNativePlatform()) {
      void this.cleanupNativeSubs();
      void NativeBleHr.disconnect().catch(() => {});
    }
    if (this.device?.gatt?.connected) {
      this.device.gatt.disconnect();
    }
    this.connected = false;
    this.bpm = 0;
    this.deviceName = null;
    this.emit();
  }

  private async cleanupNativeSubs(): Promise<void> {
    if (this.nativeDataSub) {
      try {
        await this.nativeDataSub.remove();
      } catch {
        // tiho
      }
      this.nativeDataSub = null;
    }
    if (this.nativeDiscSub) {
      try {
        await this.nativeDiscSub.remove();
      } catch {
        // tiho
      }
      this.nativeDiscSub = null;
    }
  }

  private parseMeasurement(value: DataView): number {
    const flags = value.getUint8(0);
    const is16Bit = (flags & 0x01) !== 0;
    return is16Bit ? value.getUint16(1, true) : value.getUint8(1);
  }
}
