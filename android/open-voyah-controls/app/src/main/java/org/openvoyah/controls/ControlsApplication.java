package org.openvoyah.controls;

import android.app.Application;
import android.content.res.Configuration;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import org.openvoyah.controls.core.display.DisplayEventBus;
import org.openvoyah.controls.data.settings.LocalSettingsArchive;
import org.openvoyah.controls.diagnostics.ControlsLog;
import org.openvoyah.controls.diagnostics.Diagnostics;
import org.openvoyah.controls.platform.audio.MediaDuck;
import org.openvoyah.controls.platform.startup.StartupWork;
import org.openvoyah.controls.platform.voice.QuickVoicePreparation;

/** Process entry: diagnostics come first so the recovery of an interrupted settings restore is already recorded. */
public final class ControlsApplication extends Application {
    private final Handler displayQueue = new Handler(Looper.getMainLooper());
    private final DisplayEventBus displayEvents = new DisplayEventBus(SystemClock::elapsedRealtime, displayQueue::postDelayed);

    DisplayEventBus displayEvents() { return displayEvents; }

    @Override public void onCreate() {
        super.onCreate();
        UiText.attach(this);
        Diagnostics.install(this, BuildConfig.DEBUG, BuildConfig.VERSION_NAME, BuildConfig.VERSION_CODE);
        // The short-lived process that relaunches Controls from Settings does none of the start-up work below.
        if (AppRestartActivity.isHelperProcess()) return;
        // Every process start (boot, jobs, services) passes here; the archive opens about twenty stores.
        try { if (LocalSettingsArchive.hasPendingRollback(this)) new LocalSettingsArchive(this).recoverInterruptedRestore(); }
        catch (Exception ex) { ControlsLog.error("settings_restore_recovery", ex, "outcome", "failed"); }
        QuickVoicePreparation.start(this);
        // The app grid can wait until the intro has finished. Voice must already be warming up.
        StartupWork.afterIntro(() -> {
            org.openvoyah.controls.platform.apps.AppCatalogCache.start(this);
        });
        // Puts back a media level a killed process left lowered, and lowers media during phone calls.
        MediaDuck.start(this);
        // The home screen weather jobs may be gone after an update or reinstall; put them back and refresh if due.
        try { org.openvoyah.controls.platform.weather.HomeWeatherJobs.ensure(this); }
        catch (RuntimeException ex) { ControlsLog.warn("home_weather_job", ex, "outcome", "ensure_failed"); }
    }

    @Override public void onConfigurationChanged(Configuration newConfig) {
        super.onConfigurationChanged(newConfig);
        // The localized resources were derived from the previous configuration.
        UiText.invalidate();
    }
}
