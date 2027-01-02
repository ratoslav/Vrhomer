package si.vrhomer.app;

import android.Manifest;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.os.Bundle;
import android.view.View;
import android.view.Window;
import android.view.WindowManager;

import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    private static final int REQ_LOCATION = 1001;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        // Registriraj nativna Vrhomer plugina (Barometer + BLE HR) pred inicializacijo Capacitorja
        registerPlugin(BarometerPlugin.class);
        registerPlugin(BleHrPlugin.class);

        super.onCreate(savedInstanceState);

        // Čista OLED črna statusna in navigacijska vrstica + zaslon ostane buden na krmilu
        Window window = getWindow();
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        window.setStatusBarColor(Color.BLACK);
        window.setNavigationBarColor(Color.BLACK);
        WindowInsetsControllerCompat controller =
            WindowCompat.getInsetsController(window, window.getDecorView());
        if (controller != null) {
            controller.setAppearanceLightStatusBars(false);
            controller.setAppearanceLightNavigationBars(false);
        }

        // Android 15 (API 35 / Pixel 8) edge-to-edge zaščita: čist črn rob za uro in spodnjo vrstico
        View content = findViewById(android.R.id.content);
        if (content != null) {
            content.setBackgroundColor(Color.BLACK);
            ViewCompat.setOnApplyWindowInsetsListener(content, (v, insets) -> {
                Insets bars = insets.getInsets(WindowInsetsCompat.Type.systemBars());
                v.setPadding(bars.left, bars.top, bars.right, bars.bottom);
                return insets;
            });
        }

        // Ob prvem zagonu zaprosi za natančno GPS lokacijo, da navigator.geolocation deluje takoj
        if (
            ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_FINE_LOCATION)
                != PackageManager.PERMISSION_GRANTED
        ) {
            ActivityCompat.requestPermissions(
                this,
                new String[] {
                    Manifest.permission.ACCESS_FINE_LOCATION,
                    Manifest.permission.ACCESS_COARSE_LOCATION
                },
                REQ_LOCATION
            );
        }
    }
}
