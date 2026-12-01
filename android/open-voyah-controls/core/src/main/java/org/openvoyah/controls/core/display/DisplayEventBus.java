package org.openvoyah.controls.core.display;

import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.TimeUnit;
import java.util.function.Consumer;
import java.util.function.LongSupplier;

/** Local, typed display events. Publishers and observers use the same event thread. */
public final class DisplayEventBus {
    private static final long ROUTE_LEASE_MILLIS = 10_000L;
    private static final long UNLEASED = -1L;

    @FunctionalInterface public interface DelayedEvent {
        void schedule(Runnable event, long delayMillis);
    }

    public record Media(String title, String artist, String album, boolean playing) {
        public static final Media EMPTY = new Media("", "", "", false);
        public boolean available() { return !title.isEmpty(); }
    }

    public record Navigation(String road, String nextRoad, int meters, boolean routeUpdate) {
        public static final Navigation EMPTY = new Navigation("", "", -1);

        public Navigation(String road, String nextRoad, int meters) {
            this(road, nextRoad, meters, true);
        }

        public static Navigation opened(String label) {
            // Keep the launch label for the existing display preview. It is not a road report.
            return label.isEmpty() ? EMPTY : new Navigation(label, "", -1, false);
        }
    }

    public record Snapshot(Media media, Navigation navigation, PlaybackProgress playbackProgress) {
        public Snapshot(Media media, Navigation navigation) { this(media, navigation, null); }

        public Snapshot {
            if (playbackProgress != null && (!media.available() || media.playing() != playbackProgress.advancing())) {
                playbackProgress = null;
            }
        }
    }

    private record Published(Snapshot snapshot, long routeObservedAt) {
        long routeRemaining(long now) { return ROUTE_LEASE_MILLIS - (now - routeObservedAt); }
        boolean expired(long now) { return routeObservedAt != UNLEASED && routeRemaining(now) <= 0; }
    }

    private final CopyOnWriteArrayList<Consumer<Snapshot>> observers = new CopyOnWriteArrayList<>();
    private final LongSupplier elapsedMillis;
    private final DelayedEvent delayedEvent;
    private volatile Published published = new Published(new Snapshot(Media.EMPTY, Navigation.EMPTY), UNLEASED);
    private long lastFeedEventAt = UNLEASED;
    private boolean expirationScheduled;

    public DisplayEventBus() {
        this(() -> TimeUnit.NANOSECONDS.toMillis(System.nanoTime()), null);
    }

    public DisplayEventBus(LongSupplier elapsedMillis, DelayedEvent delayedEvent) {
        this.elapsedMillis = elapsedMillis;
        this.delayedEvent = delayedEvent;
    }

    public Snapshot snapshot() {
        Published before = published;
        Snapshot snapshot = before.snapshot();
        if (!before.expired(elapsedMillis.getAsLong())) return snapshot;
        return new Snapshot(snapshot.media(), Navigation.EMPTY, snapshot.playbackProgress());
    }

    public Runnable observe(Consumer<Snapshot> observer) {
        observers.add(observer);
        return () -> observers.remove(observer);
    }

    public void publishMedia(Media media) { publishMedia(media, null); }

    public void publishMedia(Media media, PlaybackProgress playbackProgress) {
        Published before = published;
        boolean expired = before.expired(elapsedMillis.getAsLong());
        update(new Snapshot(media, expired ? Navigation.EMPTY : before.snapshot().navigation(), playbackProgress),
            expired ? UNLEASED : before.routeObservedAt());
    }

    public void publishNavigation(Navigation navigation) { publishNavigation(navigation, UNLEASED); }

    /** A live feed can renew identical route data without redrawing the preview or replacing an app-launch label. */
    public void publishNavigationFeed(Navigation navigation, long observedAt, boolean heartbeat) {
        long now = elapsedMillis.getAsLong();
        if (observedAt < 0 || observedAt < lastFeedEventAt || observedAt > now || now - observedAt >= ROUTE_LEASE_MILLIS) return;
        if (heartbeat && !published.snapshot().navigation().routeUpdate()) return;
        lastFeedEventAt = observedAt;
        publishNavigation(navigation, Navigation.EMPTY.equals(navigation) ? UNLEASED : observedAt);
        scheduleRouteExpiration();
    }

    /** Drop any outstanding route and reject feed events queued before a known disconnect. */
    public void clearNavigationFeed() {
        lastFeedEventAt = elapsedMillis.getAsLong() + 1;
        if (published.snapshot().navigation().routeUpdate()) publishNavigation(Navigation.EMPTY);
    }

    private void publishNavigation(Navigation navigation, long observedAt) {
        Snapshot before = published.snapshot();
        update(new Snapshot(before.media(), navigation, before.playbackProgress()), observedAt);
    }

    private void scheduleRouteExpiration() {
        Published before = published;
        if (delayedEvent == null || expirationScheduled || before.routeObservedAt() == UNLEASED) return;
        expirationScheduled = true;
        delayedEvent.schedule(this::checkRouteExpiration, Math.max(0L, before.routeRemaining(elapsedMillis.getAsLong())));
    }

    private void checkRouteExpiration() {
        expirationScheduled = false;
        if (published.expired(elapsedMillis.getAsLong())) publishNavigation(Navigation.EMPTY);
        else scheduleRouteExpiration();
    }

    private void update(Snapshot next, long observedAt) {
        Published before = published;
        published = new Published(next, observedAt);
        if (next.equals(before.snapshot()) && !before.expired(elapsedMillis.getAsLong())) return;
        for (Consumer<Snapshot> observer : observers) observer.accept(next);
    }
}
