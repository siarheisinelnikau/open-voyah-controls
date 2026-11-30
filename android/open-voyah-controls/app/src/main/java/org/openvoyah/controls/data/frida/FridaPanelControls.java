package org.openvoyah.controls.data.frida;

import android.content.Context;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import java.io.IOException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.function.Consumer;
import org.openvoyah.controls.ButtonAccessibilityService;
import org.openvoyah.controls.R;
import org.openvoyah.controls.UiText;
import org.openvoyah.controls.core.PanelControls.Operation;
import org.openvoyah.controls.core.PanelControls.Result;
import org.openvoyah.controls.core.PanelControls;
import org.openvoyah.controls.data.settings.SettingsStore;

public final class FridaPanelControls implements PanelControls {
    private static final ExecutorService WORKER = Executors.newSingleThreadExecutor();
    private static final long BUTTON_SERVICE_WAIT_MS = 5000;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final Context context;
    private final FridaBridge bridge;
    private final SettingsStore settings;

    public FridaPanelControls(Context context, SettingsStore settings) {
        this.context = context.getApplicationContext();
        this.bridge = new FridaBridge(this.context);
        this.settings = settings;
    }

    @Override public String health() { return FridaBridge.lastHealth(context); }
    @Override public boolean configured() { return FridaBridge.wasConfigured(context); }
    @Override public boolean hasInstrumentCardPin() {
        try {
            return bridge.hasInstrumentCardPin();
        } catch (Exception unavailable) {
            // Settings can still render when the privileged firmware boundary refuses this device.
            if (unavailable instanceof ProductionRootAccess.Refused) return false;
            throw unavailable;
        }
    }
    @Override public boolean activationPaused() { return FridaBridge.activationPaused(context); }

    @Override public void checkActivation(Consumer<Boolean> done) {
        WORKER.execute(() -> {
            boolean paused;
            try { paused = bridge.checkActivationPaused(); }
            catch (Exception ex) { paused = FridaBridge.activationPaused(context); }
            boolean answer = paused;
            main.post(() -> done.accept(answer));
        });
    }

    @Override public void run(Operation operation, Consumer<Result> done) {
        WORKER.execute(() -> {
            Result result;
            try { result = new Result(true, perform(operation)); }
            catch (Exception ex) { result = new Result(false, FridaFailureText.message(ex)); }
            Result completed = result;
            main.post(() -> done.accept(completed));
        });
    }

    private String perform(Operation operation) throws Exception {
        return switch (operation) {
            case CONNECT -> {
                bridge.connect(settings.load());
                yield UiText.get(R.string.ui_74) + bridge.status();
            }
            case STATUS -> bridge.status();
            case DISCONNECT -> {
                bridge.disconnect();
                yield UiText.get(R.string.ui_77);
            }
            case BUTTON_SERVICE -> {
                bridge.enableButtonService();
                yield UiText.get(awaitButtonService() ? R.string.button_service_connected : R.string.button_service_pending);
            }
            case NAVIGATOR_WIDGET -> {
                bridge.openNavigatorWidgetSettings();
                yield UiText.get(R.string.home_navigator_widget_opened);
            }
            case OPEN_DRIVER_NAVIGATOR -> driverNavigatorMessage(bridge.driverNavigatorWindow(true));
            case CLOSE_DRIVER_NAVIGATOR -> driverNavigatorMessage(bridge.driverNavigatorWindow(false));
        };
    }

    private static String driverNavigatorMessage(String status) throws IOException {
        if (status.equals("shown")) return UiText.get(R.string.driver_navigator_shown);
        if (status.equals("restored")) return UiText.get(R.string.driver_navigator_restored);
        int reason = switch (status) {
            case "unavailable" -> R.string.driver_navigator_unavailable;
            case "missing_pin" -> R.string.driver_media_missing_pin;
            case "forbidden" -> R.string.driver_media_forbidden;
            case "no_slot" -> R.string.driver_navigator_no_slot;
            case "denied" -> R.string.driver_navigator_denied;
            case "not_installed" -> R.string.driver_navigator_not_installed;
            case "in_use" -> R.string.driver_navigator_in_use;
            case "unconfirmed", "busy" -> R.string.driver_navigator_unconfirmed;
            default -> R.string.driver_navigator_failed;
        };
        throw new IOException(UiText.get(reason));
    }

    /** Android binds the service in this process shortly after the setting changes. */
    private static boolean awaitButtonService() throws InterruptedException {
        long deadline = SystemClock.elapsedRealtime() + BUTTON_SERVICE_WAIT_MS;
        while (!ButtonAccessibilityService.isConnected()) {
            if (SystemClock.elapsedRealtime() >= deadline) return false;
            Thread.sleep(100);
        }
        return true;
    }

    @Override public void publish(Consumer<String> error) {
        bridge.publishAsync(message -> main.post(() -> error.accept(message)));
    }
}
