package org.openvoyah.controls.core.display;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;

import java.util.ArrayList;
import java.util.List;
import org.junit.Test;
import org.openvoyah.controls.core.display.DisplayEventBus.Media;
import org.openvoyah.controls.core.display.DisplayEventBus.Navigation;
import org.openvoyah.controls.core.display.DisplayEventBus.Snapshot;

public class DisplayEventBusNavigationTest {
    private static final Navigation ROUTE = new Navigation("Central Road", "Bridge Street", 150);

    @Test public void equalRouteHeartbeatsRenewTheLeaseWithoutRedrawingAndExpiryKeepsMedia() {
        var source = new Source();
        var observed = new ArrayList<Snapshot>();
        var track = new Media("Track", "Artist", "", false);
        source.events.publishMedia(track);
        source.events.observe(observed::add);
        source.route(ROUTE, false);

        source.moveTo(4_000);
        source.route(ROUTE, true);
        source.moveTo(7_000);
        source.route(ROUTE, true);
        source.moveTo(11_000); // The original deadline checks the most recent heartbeat.
        assertEquals(List.of(new Snapshot(track, ROUTE)), observed);

        source.moveTo(17_000);
        assertEquals(List.of(new Snapshot(track, ROUTE), new Snapshot(track, Navigation.EMPTY)), observed);
        assertNull(source.check);
    }

    @Test public void aDelayedCheckDoesNotExposeAnExpiredRouteAndFreshEqualDataCanReturn() {
        var source = new Source();
        var observed = new ArrayList<Navigation>();
        source.events.observe(snapshot -> observed.add(snapshot.navigation()));
        source.route(ROUTE, false);
        source.now = 12_000; // A callback on the event thread may be delayed while the device sleeps.

        assertEquals(Navigation.EMPTY, source.events.snapshot().navigation());
        source.route(ROUTE, true);
        assertEquals(List.of(ROUTE, ROUTE), observed);
        source.moveTo(22_000);
        assertEquals(List.of(ROUTE, ROUTE, Navigation.EMPTY), observed);
    }

    @Test public void disconnectClearsTheRouteAndRejectsQueuedEventsWithoutClearingLaunchLabels() {
        var source = new Source();
        source.route(ROUTE, false);
        source.moveTo(2_000);
        source.events.clearNavigationFeed();
        source.events.publishNavigationFeed(ROUTE, 1_999, true);
        assertEquals(Navigation.EMPTY, source.events.snapshot().navigation());

        source.moveTo(3_000);
        var opened = Navigation.opened("Navigator");
        source.events.publishNavigation(opened);
        source.route(ROUTE, true);
        source.events.clearNavigationFeed();
        assertEquals(opened, source.events.snapshot().navigation());
    }

    @Test public void olderRoutesCannotReplaceAnEndOrResurrectFromAnExpiredBroadcast() {
        var source = new Source();
        source.route(ROUTE, false);
        source.moveTo(2_000);
        source.route(Navigation.EMPTY, false);
        source.events.publishNavigationFeed(ROUTE, 1_999, true);
        assertEquals(Navigation.EMPTY, source.events.snapshot().navigation());

        source.moveTo(13_000);
        source.events.publishNavigationFeed(ROUTE, 2_500, true);
        assertEquals(Navigation.EMPTY, source.events.snapshot().navigation());
        source.route(ROUTE, false);
        assertEquals(ROUTE, source.events.snapshot().navigation());
    }

    private static final class Source {
        long now = 1_000;
        long deadline;
        Runnable check;
        final DisplayEventBus events = new DisplayEventBus(() -> now, (event, delay) -> {
            assertNull(check);
            check = event;
            deadline = now + delay;
        });

        void route(Navigation navigation, boolean heartbeat) {
            events.publishNavigationFeed(navigation, now, heartbeat);
        }

        void moveTo(long time) {
            now = time;
            if (check == null || deadline > now) return;
            Runnable ready = check;
            check = null;
            assertNotNull(ready);
            ready.run();
        }
    }
}
