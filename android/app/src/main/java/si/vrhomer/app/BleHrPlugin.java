package si.vrhomer.app;

import android.Manifest;
import android.annotation.SuppressLint;
import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothDevice;
import android.bluetooth.BluetoothGatt;
import android.bluetooth.BluetoothGattCallback;
import android.bluetooth.BluetoothGattCharacteristic;
import android.bluetooth.BluetoothGattDescriptor;
import android.bluetooth.BluetoothGattService;
import android.bluetooth.BluetoothManager;
import android.bluetooth.BluetoothProfile;
import android.bluetooth.le.BluetoothLeScanner;
import android.bluetooth.le.ScanCallback;
import android.bluetooth.le.ScanFilter;
import android.bluetooth.le.ScanResult;
import android.bluetooth.le.ScanSettings;
import android.content.Context;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.ParcelUuid;

import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import java.util.Collections;
import java.util.UUID;

/**
 * Nativni Android BLE Heart Rate plugin (standardni servis 0x180D / karakteristika 0x2A37),
 * ker Android System WebView ne podpira Web Bluetooth API-ja (navigator.bluetooth).
 */
@CapacitorPlugin(
    name = "BleHr",
    permissions = {
        @Permission(
            alias = "ble",
            strings = {
                Manifest.permission.BLUETOOTH_SCAN,
                Manifest.permission.BLUETOOTH_CONNECT
            }
        ),
        @Permission(
            alias = "location",
            strings = {
                Manifest.permission.ACCESS_FINE_LOCATION
            }
        )
    }
)
public class BleHrPlugin extends Plugin {

    private static final UUID HR_SERVICE_UUID = UUID.fromString("0000180d-0000-1000-8000-00805f9b34fb");
    private static final UUID HR_MEASUREMENT_UUID = UUID.fromString("00002a37-0000-1000-8000-00805f9b34fb");
    private static final UUID CCCD_UUID = UUID.fromString("00002902-0000-1000-8000-00805f9b34fb");

    private BluetoothAdapter bluetoothAdapter;
    private BluetoothLeScanner scanner;
    private BluetoothGatt gatt;
    private String connectedDeviceName = "BLE HR pas";
    private boolean scanning = false;
    private PluginCall pendingConnectCall;
    private final Handler handler = new Handler(Looper.getMainLooper());

    @Override
    public void load() {
        BluetoothManager bm = (BluetoothManager) getContext().getSystemService(Context.BLUETOOTH_SERVICE);
        if (bm != null) {
            bluetoothAdapter = bm.getAdapter();
        }
    }

    @PluginMethod
    public void connect(PluginCall call) {
        if (bluetoothAdapter == null) {
            call.reject("Ta naprava nima podpore za Bluetooth LE.");
            return;
        }
        if (!bluetoothAdapter.isEnabled()) {
            call.reject("Vklopi Bluetooth na telefonu in poskusi znova.");
            return;
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            if (getPermissionState("ble") != PermissionState.GRANTED) {
                requestPermissionForAlias("ble", call, "onBlePermResult");
                return;
            }
        } else {
            if (getPermissionState("location") != PermissionState.GRANTED) {
                requestPermissionForAlias("location", call, "onBlePermResult");
                return;
            }
        }

        startScanAndConnect(call);
    }

    @PermissionCallback
    private void onBlePermResult(PluginCall call) {
        String alias = Build.VERSION.SDK_INT >= Build.VERSION_CODES.S ? "ble" : "location";
        if (getPermissionState(alias) == PermissionState.GRANTED) {
            startScanAndConnect(call);
        } else {
            call.reject("Dovoljenje za Bluetooth je bilo zavrnjeno.");
        }
    }

    @SuppressLint("MissingPermission")
    private void startScanAndConnect(PluginCall call) {
        cleanupConnection();
        pendingConnectCall = call;

        scanner = bluetoothAdapter.getBluetoothLeScanner();
        if (scanner == null) {
            pendingConnectCall = null;
            call.reject("BLE skener trenutno ni na voljo.");
            return;
        }

        ScanFilter filter = new ScanFilter.Builder()
            .setServiceUuid(new ParcelUuid(HR_SERVICE_UUID))
            .build();
        ScanSettings settings = new ScanSettings.Builder()
            .setScanMode(ScanSettings.SCAN_MODE_LOW_LATENCY)
            .build();

        scanning = true;
        scanner.startScan(Collections.singletonList(filter), settings, scanCallback);

        handler.postDelayed(() -> {
            if (scanning) {
                stopScan();
                if (pendingConnectCall != null) {
                    PluginCall c = pendingConnectCall;
                    pendingConnectCall = null;
                    c.reject("Ni najdenega BLE prsnega pasu (0x180D). Preveri, da je pas navlažen in aktiven.");
                }
            }
        }, 10_000L);
    }

    @SuppressLint("MissingPermission")
    private void stopScan() {
        if (scanning && scanner != null) {
            try {
                scanner.stopScan(scanCallback);
            } catch (Exception ignored) {}
        }
        scanning = false;
    }

    private final ScanCallback scanCallback = new ScanCallback() {
        @SuppressLint("MissingPermission")
        @Override
        public void onScanResult(int callbackType, ScanResult result) {
            if (!scanning || result == null || result.getDevice() == null) return;
            stopScan();

            BluetoothDevice device = result.getDevice();
            String name = device.getName();
            connectedDeviceName = (name != null && !name.isEmpty()) ? name : "BLE HR pas";
            gatt = device.connectGatt(getContext(), false, gattCallback, BluetoothDevice.TRANSPORT_LE);
        }

        @Override
        public void onScanFailed(int errorCode) {
            stopScan();
            if (pendingConnectCall != null) {
                PluginCall c = pendingConnectCall;
                pendingConnectCall = null;
                c.reject("BLE iskanje ni uspelo (koda " + errorCode + ").");
            }
        }
    };

    private final BluetoothGattCallback gattCallback = new BluetoothGattCallback() {
        @SuppressLint("MissingPermission")
        @Override
        public void onConnectionStateChange(BluetoothGatt g, int status, int newState) {
            if (newState == BluetoothProfile.STATE_CONNECTED) {
                g.discoverServices();
            } else if (newState == BluetoothProfile.STATE_DISCONNECTED) {
                if (pendingConnectCall != null) {
                    PluginCall c = pendingConnectCall;
                    pendingConnectCall = null;
                    c.reject("Povezava s pasom je bila prekinjena.");
                }
                cleanupConnection();
                notifyListeners("hrDisconnected", new JSObject());
            }
        }

        @SuppressLint("MissingPermission")
        @Override
        public void onServicesDiscovered(BluetoothGatt g, int status) {
            if (status != BluetoothGatt.GATT_SUCCESS) {
                if (pendingConnectCall != null) {
                    PluginCall c = pendingConnectCall;
                    pendingConnectCall = null;
                    c.reject("Odkrivanje HR servisa ni uspelo.");
                }
                cleanupConnection();
                return;
            }
            BluetoothGattService hrService = g.getService(HR_SERVICE_UUID);
            BluetoothGattCharacteristic hrChar =
                hrService != null ? hrService.getCharacteristic(HR_MEASUREMENT_UUID) : null;
            if (hrChar == null) {
                if (pendingConnectCall != null) {
                    PluginCall c = pendingConnectCall;
                    pendingConnectCall = null;
                    c.reject("Naprava nima standardne karakteristike srčnega utripa (0x2A37).");
                }
                cleanupConnection();
                return;
            }

            g.setCharacteristicNotification(hrChar, true);
            BluetoothGattDescriptor cccd = hrChar.getDescriptor(CCCD_UUID);
            if (cccd != null) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    g.writeDescriptor(cccd, BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE);
                } else {
                    cccd.setValue(BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE);
                    g.writeDescriptor(cccd);
                }
            }

            if (pendingConnectCall != null) {
                PluginCall c = pendingConnectCall;
                pendingConnectCall = null;
                JSObject ret = new JSObject();
                ret.put("connected", true);
                ret.put("deviceName", connectedDeviceName);
                c.resolve(ret);
            }
        }

        @Override
        public void onCharacteristicChanged(
            BluetoothGatt g,
            BluetoothGattCharacteristic characteristic,
            byte[] value
        ) {
            handleHrBytes(value);
        }

        @Deprecated
        @Override
        public void onCharacteristicChanged(
            BluetoothGatt g,
            BluetoothGattCharacteristic characteristic
        ) {
            if (characteristic != null) {
                handleHrBytes(characteristic.getValue());
            }
        }
    };

    private void handleHrBytes(byte[] value) {
        if (value == null || value.length < 2) return;
        int flags = value[0] & 0xFF;
        boolean is16Bit = (flags & 0x01) != 0;
        int bpm;
        if (is16Bit && value.length >= 3) {
            bpm = (value[1] & 0xFF) | ((value[2] & 0xFF) << 8);
        } else {
            bpm = value[1] & 0xFF;
        }
        if (bpm < 30 || bpm > 240) return;

        JSObject data = new JSObject();
        data.put("bpm", bpm);
        data.put("deviceName", connectedDeviceName);
        notifyListeners("hrData", data);
    }

    @PluginMethod
    public void disconnect(PluginCall call) {
        cleanupConnection();
        JSObject ret = new JSObject();
        ret.put("disconnected", true);
        call.resolve(ret);
    }

    @SuppressLint("MissingPermission")
    private void cleanupConnection() {
        handler.removeCallbacksAndMessages(null);
        stopScan();
        if (gatt != null) {
            try {
                gatt.disconnect();
                gatt.close();
            } catch (Exception ignored) {}
            gatt = null;
        }
    }

    @Override
    protected void handleOnDestroy() {
        cleanupConnection();
        super.handleOnDestroy();
    }
}
