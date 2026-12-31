import type { HeartRateState } from '../types';
import { hrZoneInfo } from './geo';

const HR_SERVICE_UUID = 0x180d;
const HR_MEASUREMENT_UUID = 0x2a37;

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
 * Če pas ni povezan, podpira simuliran srčni utrip za testiranje barvnih con HR.
 */
export class HeartRateManager {
  private device: BluetoothDeviceLike | null = null;
  private bpm = 0;
  private connected = false;
  private deviceName: string | null = null;
  private error: string | null = null;
  private maxHr = 190;
  private useSimulated = true;
  private onChange: (state: HeartRateState) => void;

  constructor(onChange: (state: HeartRateState) => void) {
    this.onChange = onChange;
  }

  isSupported(): boolean {
    return typeof navigator !== 'undefined' && 'bluetooth' in navigator;
  }

  setMaxHr(maxHr: number): void {
    this.maxHr = Math.max(120, Math.min(230, maxHr));
    this.emit();
  }

  setUseSimulated(val: boolean): void {
    this.useSimulated = val;
    this.emit();
  }

  updateSimulatedBpm(simBpm: number): void {
    if (this.connected || !this.useSimulated) return;
    this.bpm = Math.round(simBpm);
    this.emit();
  }

  getState(): HeartRateState {
    const simulated = !this.connected && this.useSimulated;
    const displayedBpm = this.connected || simulated ? this.bpm : 0;
    const z = hrZoneInfo(displayedBpm || 95, this.maxHr);
    return {
      bpm: displayedBpm,
      connected: this.connected,
      simulated,
      deviceName: this.deviceName,
      zone: z.zone,
      zoneLabel: z.label,
      zoneColor: displayedBpm > 0 ? z.color : '#475569',
      error: this.error,
    };
  }

  private emit(): void {
    this.onChange(this.getState());
  }

  async connect(): Promise<void> {
    this.error = null;
    const nav = navigator as NavigatorWithBluetooth;
    if (!nav.bluetooth) {
      this.error = 'Web Bluetooth ni podprt v tem brskalniku (uporabite Chrome/Android).';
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
      // Ne prikazuj agresivne napake, če je uporabnik sam zaprl okno izbire.
      if (!/cancelled|canceled/i.test(msg)) {
        this.error = msg;
      }
      this.connected = false;
      this.emit();
    }
  }

  disconnect(): void {
    if (this.device?.gatt?.connected) {
      this.device.gatt.disconnect();
    }
    this.connected = false;
    this.deviceName = null;
    this.emit();
  }

  private parseMeasurement(value: DataView): number {
    const flags = value.getUint8(0);
    const is16Bit = (flags & 0x01) !== 0;
    return is16Bit ? value.getUint16(1, true) : value.getUint8(1);
  }
}
