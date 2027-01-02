package si.vrhomer.app;

import android.content.Context;
import android.hardware.Sensor;
import android.hardware.SensorEvent;
import android.hardware.SensorEventListener;
import android.hardware.SensorManager;
import android.view.WindowManager;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Nativni Android barometer (Sensor.TYPE_PRESSURE) za Google Pixel 8 in ostale Android telefone.
 * Meri zračni tlak (~15 Hz), ga zgladi z EMA filtrom in v JS pošilja relativno barometrično
 * višino na 500 ms (2 Hz) — brez nepotrebne porabe baterije.
 */
@CapacitorPlugin(name = "Barometer")
public class BarometerPlugin extends Plugin implements SensorEventListener {

    private SensorManager sensorManager;
    private Sensor pressureSensor;
    private boolean isRunning = false;

    private double smoothedHpa = Double.NaN;
    private long lastEmitMs = 0L;

    private static final double EMA_ALPHA = 0.18;
    private static final long EMIT_INTERVAL_MS = 500L;

    @Override
    public void load() {
        sensorManager = (SensorManager) getContext().getSystemService(Context.SENSOR_SERVICE);
        if (sensorManager != null) {
            pressureSensor = sensorManager.getDefaultSensor(Sensor.TYPE_PRESSURE);
        }
    }

    @PluginMethod
    public void isAvailable(PluginCall call) {
        JSObject ret = new JSObject();
        boolean available = pressureSensor != null;
        ret.put("available", available);
        if (available) {
            ret.put("sensorName", pressureSensor.getName());
            ret.put("vendor", pressureSensor.getVendor());
        }
        call.resolve(ret);
    }

    @PluginMethod
    public void start(PluginCall call) {
        if (sensorManager == null || pressureSensor == null) {
            call.reject("Barometer senzor na tej napravi ni na voljo.");
            return;
        }
        if (!isRunning) {
            smoothedHpa = Double.NaN;
            lastEmitMs = 0L;
            sensorManager.registerListener(this, pressureSensor, SensorManager.SENSOR_DELAY_UI);
            isRunning = true;
        }
        JSObject ret = new JSObject();
        ret.put("started", true);
        ret.put("sensorName", pressureSensor.getName());
        call.resolve(ret);
    }

    @PluginMethod
    public void stop(PluginCall call) {
        if (isRunning && sensorManager != null) {
            sensorManager.unregisterListener(this);
            isRunning = false;
        }
        JSObject ret = new JSObject();
        ret.put("stopped", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void setKeepScreenOn(PluginCall call) {
        boolean enabled = call.getBoolean("enabled", true);
        if (getActivity() != null) {
            getActivity().runOnUiThread(() -> {
                if (enabled) {
                    getActivity().getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                } else {
                    getActivity().getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                }
            });
        }
        JSObject ret = new JSObject();
        ret.put("enabled", enabled);
        call.resolve(ret);
    }

    @Override
    public void onSensorChanged(SensorEvent event) {
        if (event == null || event.sensor.getType() != Sensor.TYPE_PRESSURE) return;
        float rawHpa = event.values[0];
        if (!Float.isFinite(rawHpa) || rawHpa < 300f || rawHpa > 1200f) return;

        if (Double.isNaN(smoothedHpa)) {
            smoothedHpa = rawHpa;
        } else {
            smoothedHpa = smoothedHpa + EMA_ALPHA * (rawHpa - smoothedHpa);
        }

        long now = System.currentTimeMillis();
        if (now - lastEmitMs < EMIT_INTERVAL_MS) return;
        lastEmitMs = now;

        // Mednarodna barometrična formula (relativna višina za izračun naklona delta-h)
        double altMeters = 44330.0 * (1.0 - Math.pow(smoothedHpa / 1013.25, 1.0 / 5.255));

        JSObject data = new JSObject();
        data.put("pressureHpa", Math.round(smoothedHpa * 100.0) / 100.0);
        data.put("altitudeM", Math.round(altMeters * 100.0) / 100.0);
        data.put("timestampMs", now);
        notifyListeners("pressure", data);
    }

    @Override
    public void onAccuracyChanged(Sensor sensor, int accuracy) {
        // Ni potrebno ukrepanje
    }

    @Override
    protected void handleOnPause() {
        super.handleOnPause();
        if (isRunning && sensorManager != null) {
            sensorManager.unregisterListener(this);
        }
    }

    @Override
    protected void handleOnResume() {
        super.handleOnResume();
        if (isRunning && sensorManager != null && pressureSensor != null) {
            sensorManager.registerListener(this, pressureSensor, SensorManager.SENSOR_DELAY_UI);
        }
    }

    @Override
    protected void handleOnDestroy() {
        if (sensorManager != null) {
            sensorManager.unregisterListener(this);
        }
        isRunning = false;
        super.handleOnDestroy();
    }
}
