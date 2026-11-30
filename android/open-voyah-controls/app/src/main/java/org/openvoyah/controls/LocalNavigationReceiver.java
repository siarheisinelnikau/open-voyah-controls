package org.openvoyah.controls;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import org.openvoyah.controls.data.frida.FridaBridge;
import org.openvoyah.controls.platform.navigation.DriverNavigationProvider;
import org.openvoyah.controls.platform.navigation.NavigationBroadcast;

/** Stable component targeted by installed launcher agents. */
public final class LocalNavigationReceiver extends BroadcastReceiver {
    @Override public void onReceive(Context context, Intent intent) {
        boolean acceptFeed = FridaBridge.wasConfigured(context) && FridaBridge.navigationHookEnabled(context) &&
            FridaBridge.pendingUpdate(context) == null;
        var navigation = NavigationBroadcast.publish(intent, UiText.displayEvents(context), acceptFeed);
        if (navigation != null) DriverNavigationProvider.observe(intent, navigation);
    }
}
