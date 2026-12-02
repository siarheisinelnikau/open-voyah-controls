import { createReporter } from './report.js';
import { createHomeAppCard, homeAppComponent, homeAppDpi, homeAppPairRequest } from './home-app-card.js';
import { driverNavigatorRequest } from './driver-navigator-window.js';

// Every view this module adds carries this tag, so a later agent can remove one an earlier agent left behind.
const CARD_MARK = 'org.openvoyah.controls.homeCard';
const PACKAGE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/;
const TEXT_LIMIT = 80;
// Notification.FLAG_ONGOING_EVENT and FLAG_GROUP_SUMMARY.
const ONGOING = 0x2;
const GROUP_SUMMARY = 0x200;
// The factory map card treats a press and release within 10 px as a tap.
const TAP_SLOP = 10;
const POLL_MS = 2000;
const CARD_RETRY_MS = 30_000;

function cardRetryDue(since) {
    const elapsed = Date.now() - since;
    return elapsed < 0 || elapsed >= CARD_RETRY_MS;
}
// Id of the widget host the agent registers for the launcher package. The factory launcher hosts no widgets.
const WIDGET_HOST = 0x4f56;
// Smallest widget scale in percent the navigator's picture fits at (see widgetScale).
const MIN_WIDGET_SCALE = 90;
// The map image of Yandex Navigator's traffic widget (`traffic_widget_layout_content`).
const WIDGET_MAP_VIEW = 'traffic_widget_map_view';

/**
 * The app whose card replaces the factory navigation card, or null for the factory card. A restore request (the
 * `restoreIcons` token Controls publishes before it detaches) always means the factory card.
 */
export function cardPackage(config) {
    if (!config || config.schema !== 1 || config.restoreIcons !== undefined) return null;
    const name = config.homeCard?.package;
    return typeof name === 'string' && name.length <= 128 && PACKAGE.test(name) ? name : null;
}

/**
 * The widget's scale in the card in percent: 100 unless the configuration asks for 50 to 200, and at least 90. More is
 * larger content (text, buttons, map features) with less of the map in view; less is smaller content with more map.
 * Below 90 % the widget is laid out so large that Android refuses the navigator's picture (an update may carry
 * bitmaps of at most 6 x the display's pixels in bytes), and the card would keep an old one.
 */
export function widgetScale(config) {
    const scale = cardPackage(config) === null ? undefined : config.homeCard.scale;
    return Number.isInteger(scale) && scale >= 50 && scale <= 200 ? Math.max(scale, MIN_WIDGET_SCALE) : 100;
}

function clean(value) {
    if (value === null || value === undefined) return '';
    const text = String(value).replace(/\s+/g, ' ').trim();
    return text.length > TEXT_LIMIT ? text.slice(0, TEXT_LIMIT - 1) + '…' : text;
}

/** The navigator's newest ongoing notification, else its newest one. Group summaries carry no guidance. */
export function pickNotification(items) {
    let best = null;
    for (const item of items) {
        if (item.summary) continue;
        if (best === null || item.ongoing && !best.ongoing
            || item.ongoing === best.ongoing && item.postTime > best.postTime) best = item;
    }
    return best;
}

/**
 * The navigator's widget for a card of the given width/height ratio: the tallest one (the traffic widgets come with
 * one or two rows), then the one whose own ratio is nearest the card's. Null when the app has none.
 */
export function pickWidget(providers, aspect) {
    let best = null;
    const distance = item => Math.abs(Math.log((item.minWidth / item.minHeight) / aspect));
    for (const item of providers) {
        if (!(item.minWidth > 0 && item.minHeight > 0)) continue;
        if (best === null || item.minHeight > best.minHeight
            || item.minHeight === best.minHeight && distance(item) < distance(best)) best = item;
    }
    return best;
}

/** Text lines of a notification for the card, or null when it has none (a custom layout, for example). */
export function guidanceLines(item) {
    const lines = {title: clean(item?.title), text: clean(item?.text), sub: clean(item?.sub)};
    return lines.title || lines.text || lines.sub ? lines : null;
}

/**
 * Owns the replacement of the factory navigation cards. Runs on the launcher's UI thread; `env` does the view work.
 * Cards are kept as handles from `keep(card)`; `same(handle, card)` compares one with a live card. The rest take
 * handles: `alive`, `forget(entry)`, `removeOrphans` → count, `addOverlay(handle, name)` → overlay,
 * `render(overlay, model)`, `removeOverlay(handle, overlay)`, `pauseMap`, `resumeMap` and `open(handle, name)`.
 * `launchable(name)` tells whether the app can be started.
 */
export function createHomeCardController(env, report) {
    const entries = [];
    let target = null;
    let background = null;
    let model = null;

    function find(card) {
        return entries.find(entry => env.same(entry.card, card));
    }

    function restore(entry) {
        try {
            if (entry.overlay !== null) {
                env.removeOverlay(entry.card, entry.overlay);
                entry.overlay = null;
                entry.name = null;
                entry.background = null;
                entry.resumePending = true;
            }
            if (entry.resumePending) {
                env.resumeMap(entry.card);
                entry.resumePending = false;
            }
            return true;
        } catch (error) {
            report('restore', error);
            return false;
        }
    }

    function apply(entry, name) {
        try {
            entry.overlay = env.addOverlay(entry.card, name, background);
            if (entry.overlay === null) return;
            entry.name = name;
            entry.background = background;
            env.render(entry.overlay, model);
            env.pauseMap(entry.card);
        } catch (error) {
            report('apply', error);
            restore(entry);
        }
    }

    function reconcile(entry) {
        if (entry.resumePending && !restore(entry)) return;
        if (entry.overlay !== null && (entry.name !== target || entry.background !== background) && !restore(entry)) return;
        if (entry.overlay !== null && env.updateOverlay?.(entry.card, entry.overlay) === false) {
            restore(entry);
            return;
        }
        if (target !== null && entry.overlay === null) apply(entry, target);
    }

    function reconcileCards() {
        for (let i = entries.length - 1; i >= 0; i--) {
            const entry = entries[i];
            try {
                if (env.alive(entry.card)) reconcile(entry);
                else { env.forget?.(entry); entries.splice(i, 1); }
            }
            catch (error) { report('refresh', error); }
        }
    }

    return {
        /** Chooses the card's app from the configuration and brings every known card in line. */
        configure(name, fallback = null) {
            let next = null;
            let widget = null;
            try {
                if (fallback !== null && env.launchable(fallback)) widget = fallback;
                next = name !== null && env.launchable(name) ? name : widget;
            }
            catch (error) { report('resolve', error); }
            if (next !== target) model = null;
            target = next;
            background = next === widget ? null : widget;
            reconcileCards();
        },
        refresh: reconcileCards,
        track(card) {
            if (find(card)) return;
            const entry = {card: env.keep(card), overlay: null, name: null, background: null};
            // A card covered by an earlier agent that never restored it: take its overlay away first.
            try {
                if (env.removeOrphans(entry.card) > 0 && target === null) env.resumeMap(entry.card);
            } catch (error) { report('orphan', error); }
            entries.push(entry);
            reconcile(entry);
        },
        covers(card) {
            return find(card)?.overlay != null;
        },
        handlesTap(card) {
            const overlay = find(card)?.overlay;
            return overlay != null && !overlay.host;
        },
        open(card) {
            const entry = find(card);
            if (!entry?.name || entry.overlay?.host) return false;
            try { env.open(entry.card, entry.background ?? entry.name); return true; }
            catch (error) { report('open', error); return false; }
        },
        /** Navigator content for the covered cards; null shows the app tile. */
        show(next) {
            model = next;
            for (const entry of entries) {
                if (entry.overlay === null) continue;
                try { env.render(entry.overlay, model); }
                catch (error) { report('render', error); }
            }
        },
        target: () => target,
        notificationPackage: () => background ?? target,
        covering: () => entries.some(entry => entry.overlay !== null),
        releaseApp() {
            let released = env.cleanFailedMount?.() ?? true;
            for (const entry of entries) {
                if (!entry.overlay?.host) continue;
                if (entry.background === null) {
                    if (!restore(entry)) released = false;
                } else {
                    try { env.releaseApp(entry.overlay); }
                    catch (error) { report('app_release', error); released = false; }
                }
            }
            return released;
        },
        /** Puts every factory card back; true when none is covered any more. */
        restoreAll() {
            target = null;
            background = null;
            model = null;
            let restored = env.cleanFailedMount?.() ?? true;
            for (const entry of entries) if (!restore(entry)) restored = false;
            return restored;
        }
    };
}

function failure(code) {
    const error = new Error(code);
    error.code = code;
    return error;
}

/**
 * One widget of the navigator, hosted by the launcher for the covered cards. The launcher runs as the system uid,
 * so binding needs no user prompt. Released (host deleted, the navigator told the widget is gone) once no card
 * shows it, so turning the setting off leaves nothing registered.
 */
function createWidgetSlot(Java) {
    const Host = Java.use('android.appwidget.AppWidgetHost');
    const Manager = Java.use('android.appwidget.AppWidgetManager');
    const Info = Java.use('android.appwidget.AppWidgetProviderInfo');
    const Bundle = Java.use('android.os.Bundle');
    const Intent = Java.use('android.content.Intent');
    const ActivityThread = Java.use('android.app.ActivityThread');
    let host = null, id = -1, users = 0, provider = null, mapId = 0;

    function bind(name, aspect) {
        const app = ActivityThread.currentApplication();
        const manager = Manager.getInstance(app);
        const list = manager.getInstalledProvidersForPackage(name, null);
        const providers = [];
        for (let i = 0; i < list.size(); i++) {
            const info = Java.cast(list.get(i), Info);
            providers.push({minWidth: info.minWidth.value, minHeight: info.minHeight.value, info});
        }
        const chosen = pickWidget(providers, aspect);
        if (chosen === null) return null;
        provider = chosen.info.provider.value;
        if (host === null) host = Java.retain(Host.$new(app, WIDGET_HOST));
        // Reuse a widget this host still has for the chosen provider; drop any other.
        const ids = host.getAppWidgetIds();
        for (let i = 0; i < (ids?.length ?? 0); i++) {
            const bound = manager.getAppWidgetInfo(ids[i]);
            if (id === -1 && bound !== null && provider.equals(bound.provider.value)) id = ids[i];
            else if (ids[i] !== id) host.deleteAppWidgetId(ids[i]);
        }
        if (id === -1) {
            const next = host.allocateAppWidgetId();
            if (!manager.bindAppWidgetIdIfAllowed.overload('int', 'android.content.ComponentName')
                .call(manager, next, provider)) {
                host.deleteAppWidgetId(next);
                throw failure('widget_refused');
            }
            id = next;
        }
        if (users === 0) host.startListening();
        return manager.getAppWidgetInfo(id);
    }

    return {
        /** A view of the widget for a card of this size, or null when the navigator has no widget. */
        create(context, name, width, height) {
            const info = bind(name, width / height);
            if (info === null) return null;
            // The launcher activity's inflater carries AppCompat's and the skin engine's view factories, which
            // replace the widget's TextViews; RemoteViews then refuses the layout ("Couldn't add widget"). A
            // configuration context of the same display has a plain inflater of its own.
            const plain = context.createConfigurationContext(context.getResources().getConfiguration());
            const view = host.createView(plain, id, info);
            users++;
            view.setPadding(0, 0, 0, 0);
            try {
                const manager = context.getPackageManager();
                const resources = manager.getResourcesForApplication.overload('java.lang.String').call(manager, name);
                mapId = resources.getIdentifier(WIDGET_MAP_VIEW, 'id', name);
            }
            catch (_) { mapId = 0; }
            return view;
        },
        /** The id of the widget's map image in the navigator's package, 0 when it has none. */
        mapId: () => mapId,
        /**
         * Tells the navigator the size the widget is laid out at, in dp, and asks it to draw for that size. Yandex
         * Navigator draws its map once per update (a job that reads the widget's maximum size) and ignores a mere
         * options change, so without the update its old picture stays, too small or cropped. The provider is not
         * exported; the launcher runs as the system uid, which may still send to it.
         */
        size(view, widthDp, heightDp) {
            view.updateAppWidgetSize(Bundle.$new(), widthDp, heightDp, widthDp, heightDp);
            if (provider === null || id === -1) return;
            const intent = Intent.$new.overload('java.lang.String').call(Intent, 'android.appwidget.action.APPWIDGET_UPDATE');
            intent.setComponent(provider);
            intent.putExtra.overload('java.lang.String', '[I').call(intent, 'appWidgetIds', Java.array('int', [id]));
            ActivityThread.currentApplication().sendBroadcast(intent);
        },
        /**
         * No card shows the widget any more. The widget stays bound, with the settings the driver chose in
         * Navigator (theme, map scale), for the next card or the next agent.
         */
        drop() {
            users = Math.max(0, users - 1);
            if (users === 0 && host !== null) host.stopListening();
        },
        /** The setting is off: delete the host and its widget, so nothing stays registered. */
        release() {
            if (host === null) return;
            const released = host;
            host = null;
            id = -1;
            provider = null;
            mapId = 0;
            try { if (users > 0) released.stopListening(); }
            finally {
                users = 0;
                released.deleteHost();
                released.$dispose();
            }
        }
    };
}

function within(down, x, y) {
    return down !== null && Math.abs(x - down[0]) < TAP_SLOP && Math.abs(y - down[1]) < TAP_SLOP;
}

/**
 * Replaces the launcher's Baidu navigation card with a card for the configured navigator (Yandex Navigator in
 * Controls). The card hosts the navigator's own widget (Yandex Navigator's traffic map). Without one it shows the
 * navigator's ongoing notification, else its icon and name. A tap outside the widget's buttons opens the navigator on
 * display 0. Baidu's map stays in the view tree, paused and
 * covered, so the factory card comes back unchanged when the setting is turned off or Controls detaches.
 *
 * The overlay itself is not clickable: taps reach the factory `MapWidgetLayout`, whose touch dispatch is hooked.
 * If the agent ever disappears without restoring, its hook goes with it and taps open Baidu again.
 */
export function installHomeNavigationCard(Java, {readConfig, readDriverNavigatorRequest, readPairRequest, launch, onNavigation = () => {},
    report = createReporter('OVC_HOME_CARD_ERROR')} = {}) {
    const hooks = [];
    let controller = null, timer = null, poll = null, disposed = false;
    // `applied` is the configured app last handed to the controller; `shown` keys the notification on screen, and
    // `current` keeps that model (with its retained notification) until the next one replaces it.
    let applied, shown = '', current = null;
    let reopenAppAfter = 0;
    try {
        const Card = Java.use('com.qinggan.app.launcher.homecard.HomeNaviCardView');
        const MapLayout = Java.use('com.baidu.widgetmap.MapWidgetLayout');
        const MapManager = Java.use('com.baidu.widgetmap.MapWidgetManager');
        const View = Java.use('android.view.View');
        const ViewGroup = Java.use('android.view.ViewGroup');
        const FrameLayout = Java.use('android.widget.FrameLayout');
        const FrameParams = Java.use('android.widget.FrameLayout$LayoutParams');
        const LinearLayout = Java.use('android.widget.LinearLayout');
        const LinearParams = Java.use('android.widget.LinearLayout$LayoutParams');
        const ImageView = Java.use('android.widget.ImageView');
        const ScaleType = Java.use('android.widget.ImageView$ScaleType');
        const TextView = Java.use('android.widget.TextView');
        const Truncate = Java.use('android.text.TextUtils$TruncateAt');
        const Typeface = Java.use('android.graphics.Typeface');
        const Shape = Java.use('android.graphics.drawable.GradientDrawable');
        const JString = Java.use('java.lang.String');
        const Reference = Java.use('java.lang.ref.WeakReference');
        const ActivityThread = Java.use('android.app.ActivityThread');
        const Clock = readDriverNavigatorRequest || readPairRequest ? Java.use('android.os.SystemClock') : null;
        const HostView = Java.use('android.appwidget.AppWidgetHostView');
        let appCard = null;
        try { appCard = createHomeAppCard(Java, report); }
        catch (error) { report('app_host_setup', error); }
        let appFailedAt = -Infinity;
        let failedMount = null;
        let widgetCheckedAt = null;
        let driverRequest = null;
        let pairRequest = null;
        let configuredApp = null;

        const retain = object => Java.retain(object);
        const dereference = ref => {
            const object = ref.get();
            return object === null ? null : Java.cast(object, Card);
        };
        const chars = value => JString.$new(value);

        function label(view, value) {
            view.setText.overload('java.lang.CharSequence').call(view, chars(value));
            view.setVisibility(value ? 0 : 8);
        }

        function textView(context, size, color, bold) {
            const view = TextView.$new(context);
            view.setTextSize(0, size);
            view.setTextColor(color);
            view.setGravity(17);
            view.setMaxLines(2);
            view.setEllipsize(Truncate.END.value);
            if (bold) view.setTypeface(Typeface.DEFAULT_BOLD.value);
            return view;
        }

        function cornerRadius(context) {
            const resources = context.getResources();
            const id = resources.getIdentifier('navi_dimens_16dp', 'dimen', context.getPackageName());
            return id === 0 ? 16 * resources.getDisplayMetrics().density.value : resources.getDimension(id);
        }

        function appIcon(context, name) {
            try { return context.getPackageManager().getApplicationIcon.overload('java.lang.String').call(context.getPackageManager(), name); }
            catch (_) { return null; }
        }

        function appLabel(context, name) {
            const manager = context.getPackageManager();
            const info = manager.getApplicationInfo.overload('java.lang.String', 'int').call(manager, name, 0);
            return String(manager.getApplicationLabel(info));
        }

        function removeMarked(card, releasedView = null) {
            const group = Java.cast(card, ViewGroup);
            let removed = 0;
            for (let i = group.getChildCount() - 1; i >= 0; i--) {
                const child = group.getChildAt(i);
                const tag = child?.getTag();
                if (tag === null || tag === undefined || String(tag) !== CARD_MARK) continue;
                if (!releasedView?.equals(child)) appCard?.release(child);
                group.removeViewAt(i);
                removed++;
            }
            return removed;
        }

        function pause(card) {
            MapManager.getInstance(card.getContext()).onPause();
        }

        function cardSize(card) {
            const width = card.getWidth(), height = card.getHeight();
            return width > 0 && height > 0 ? [width, height] : null;
        }

        let widgets = null, textCards = 0, scale = 1, appDpi = 160;
        const widgetOverlays = new Set();

        /**
         * Lets the navigator's map image cover its frame. The navigator centres a picture drawn for the size of its
         * last update without scaling it, so after a scale change the old picture would sit small in the card (or be
         * cut) until the new one arrives. Its new picture fills the frame either way.
         */
        function fillMap(widget) {
            const id = widgets.mapId();
            if (id === 0) return;
            const map = widget.findViewById(id);
            if (map !== null && ImageView.class.isInstance(map)) Java.cast(map, ImageView).setScaleType(ScaleType.CENTER_CROP.value);
        }

        /**
         * Lays the widget out at the card's size divided by the scale and scales the view back to the card, so it
         * always covers the whole card. The navigator draws for that logical size (more map and smaller labels below
         * 100 %, larger labels above); Android maps taps through the view's scale itself.
         */
        function layoutWidget(overlay) {
            const {widget} = overlay.views;
            const [width, height] = overlay.size;
            const w = Math.round(width / scale), h = Math.round(height / scale);
            widget.setLayoutParams(FrameParams.$new(w, h));
            widget.setPivotX(0);
            widget.setPivotY(0);
            widget.setScaleX(scale);
            widget.setScaleY(scale);
            fillMap(widget);
            widgets.size(widget, Math.round(w / overlay.density), Math.round(h / overlay.density));
        }
        try { widgets = createWidgetSlot(Java); }
        catch (error) { report('widget', error); }

        function attachWidget(overlay) {
            if (overlay.size === null) return;
            overlay.widgetCheckedAt = Date.now();
            const {root, column} = overlay.views;
            const widget = widgets?.create(root.getContext(), overlay.name, ...overlay.size);
            if (!widget) return;
            try {
                root.addView(widget, FrameParams.$new(-1, -1));
                column.setVisibility(8);
            } catch (error) {
                if (widget.getParent() !== null) root.removeView(widget);
                widgets.drop();
                throw error;
            }
            overlay.views.widget = retain(widget);
            overlay.widget = true;
            textCards--;
            widgetOverlays.add(overlay);
            try { layoutWidget(overlay); } catch (error) { report('widget_scale', error); }
        }

        function mountApp(card, target, parent) {
            if (!cardRetryDue(appFailedAt) || Date.now() < reopenAppAfter || !cleanFailedMount()) return null;
            let host = null;
            try {
                host = appCard.create(card, target, cornerRadius(card.getContext()));
                if (host === null) return null;
                if (parent.equals(card)) host.view.setTag(chars(CARD_MARK));
                Java.cast(parent, ViewGroup).addView(host.view, FrameParams.$new(-1, -1));
                return host;
            } catch (error) {
                appFailedAt = Date.now();
                if (host !== null) {
                    failedMount = host;
                    cleanFailedMount();
                }
                throw error;
            }
        }

        function releaseHost(host) {
            if (host.released) return;
            appCard.release(host.view);
            host.released = true;
        }

        // addView can throw after attaching. Keep the handle until both the display and its view are released.
        function cleanFailedMount() {
            if (failedMount === null) return true;
            try {
                releaseHost(failedMount);
                const view = failedMount.view;
                const parent = view.getParent();
                if (parent !== null) Java.cast(parent, ViewGroup).removeView(view);
                view.$dispose();
                failedMount = null;
                return true;
            } catch (error) { report('app_release', error); return false; }
        }

        function releaseApp(overlay) {
            const host = overlay.host;
            if (host === null || host === undefined) return;
            if (overlay.appTarget) {
                releaseHost(host);
                overlay.views.root.removeView(host.view);
                overlay.views.widget?.setVisibility(0);
                host.view.$dispose();
                overlay.host = null;
            }
        }

        function dropOverlay(overlay) {
            if (overlay.appTarget) releaseApp(overlay);
            else if (overlay.host) {
                releaseHost(overlay.host);
                overlay.views.root.$dispose();
                return;
            }
            if (overlay.widget) {
                widgetOverlays.delete(overlay);
                try { widgets.drop(); } catch (error) { report('widget', error); }
            } else textCards = Math.max(0, textCards - 1);
            for (const view of Object.values(overlay.views)) view.$dispose();
        }

        const env = {
            cleanFailedMount,
            same: (ref, card) => card.equals(ref.get()),
            keep: card => retain(Reference.$new(card)),
            alive: ref => ref.get() !== null,
            forget(entry) {
                if (entry.overlay) dropOverlay(entry.overlay);
                entry.card.$dispose();
            },
            launchable(name) {
                const app = ActivityThread.currentApplication();
                if (name.includes('/')) return app !== null && appCard?.canLaunch(app, name) === true;
                return app !== null && app.getPackageManager().getLaunchIntentForPackage(name) !== null;
            },
            removeOrphans(ref) {
                const card = dereference(ref);
                return card === null ? 0 : removeMarked(card);
            },
            addOverlay(ref, name, fallback) {
                const card = dereference(ref);
                if (card === null) throw failure('card_gone');
                if (!cleanFailedMount()) return null;
                removeMarked(card);
                const appTarget = name.includes('/') ? name : null;
                if (appTarget !== null && fallback === null) {
                    const host = mountApp(card, appTarget, card);
                    if (host === null) return null;
                    return {host, views: {root: host.view}};
                }
                name = fallback ?? name;
                const context = card.getContext();
                const density = context.getResources().getDisplayMetrics().density.value;
                const root = FrameLayout.$new(context);
                root.setTag(chars(CARD_MARK));
                const background = Shape.$new();
                background.setColor(0xff15181d | 0);
                background.setCornerRadius(cornerRadius(context));
                root.setBackground(background);
                root.setClipToOutline(true);
                root.setClickable(false);
                const column = LinearLayout.$new(context);
                column.setOrientation(1);
                column.setGravity(17);
                const pad = Math.round(32 * density);
                column.setPadding(pad, pad, pad, pad);
                const icon = ImageView.$new(context);
                icon.setScaleType(ScaleType.FIT_CENTER.value);
                const iconSize = Math.round(160 * density);
                const iconParams = LinearParams.$new(iconSize, iconSize);
                iconParams.bottomMargin.value = Math.round(24 * density);
                column.addView(icon, iconParams);
                const title = textView(context, 40 * density, -1, true);
                const text = textView(context, 26 * density, 0xccffffff | 0, false);
                const sub = textView(context, 22 * density, 0x99ffffff | 0, false);
                const custom = FrameLayout.$new(context);
                custom.setVisibility(8);
                for (const view of [title, text, sub, custom]) column.addView(view, LinearParams.$new(-1, -2));
                root.addView(column, FrameParams.$new(-1, -1));
                const size = cardSize(card);
                Java.cast(card, ViewGroup).addView(root, FrameParams.$new(-1, -1));
                let appName = name;
                try { appName = appLabel(context, name); } catch (_) { }
                root.setContentDescription(chars(appName));
                const views = {root: retain(root), column: retain(column), icon: retain(icon), title: retain(title),
                    text: retain(text), sub: retain(sub), custom: retain(custom)};
                const overlay = {name, appName, appTarget, host: null, widget: false, widgetCheckedAt: -Infinity,
                    views, size, density};
                textCards++;
                try { attachWidget(overlay); } catch (error) { report('widget', error); }
                return overlay;
            },
            render(overlay, model) {
                if (overlay.widget || overlay.host) return;
                const {icon, title, text, sub, custom} = overlay.views;
                const context = icon.getContext();
                custom.removeAllViews();
                custom.setVisibility(8);
                let drawable = null;
                const visible = model?.name === overlay.name ? model : null;
                if (visible?.notification) {
                    try { drawable = visible.notification.getLargeIcon()?.loadDrawable(context) ?? null; }
                    catch (error) { report('large_icon', error); }
                }
                icon.setImageDrawable(drawable ?? appIcon(context, overlay.name));
                if (visible?.lines) {
                    label(title, visible.lines.title);
                    label(text, visible.lines.text);
                    label(sub, visible.lines.sub);
                    return;
                }
                label(title, overlay.appName);
                label(text, '');
                label(sub, '');
                // A notification without text lines may carry its own layout; show that under the icon.
                const remote = visible?.notification?.contentView.value ?? null;
                if (remote === null) return;
                try {
                    custom.addView(remote.apply(context, custom));
                    custom.setVisibility(0);
                } catch (error) { report('remote_views', error); }
            },
            updateOverlay(ref, overlay) {
                const card = dereference(ref);
                if (card === null || Java.cast(card, ViewGroup).indexOfChild(overlay.views.root) < 0) return false;
                if (overlay.size !== undefined) {
                    const size = cardSize(card);
                    if (size !== null && (size[0] !== overlay.size?.[0] || size[1] !== overlay.size?.[1])) {
                        overlay.size = size;
                        if (overlay.widget) {
                            try { layoutWidget(overlay); } catch (error) { report('widget_scale', error); }
                        }
                    }
                }
                if (!overlay.host?.ready && !overlay.widget && overlay.size && cardRetryDue(overlay.widgetCheckedAt)) {
                    try { attachWidget(overlay); } catch (error) { report('widget', error); }
                }
                if (overlay.appTarget && !overlay.host) {
                    overlay.host = mountApp(card, overlay.appTarget, overlay.views.root);
                    return true;
                }
                if (!overlay.host) return true;
                const active = !overlay.host.released && appCard.update(card, overlay.host, appDpi);
                if (overlay.host.failed) appFailedAt = Date.now();
                if (!active && overlay.appTarget) {
                    releaseApp(overlay);
                    return true;
                }
                const widget = overlay.views.widget;
                if (active && widget) {
                    const visibility = overlay.host.ready ? 4 : 0;
                    if (widget.getVisibility() !== visibility) widget.setVisibility(visibility);
                }
                return active;
            },
            releaseApp,
            removeOverlay(ref, overlay) {
                if (overlay.appTarget) releaseApp(overlay);
                else if (overlay.host) releaseHost(overlay.host);
                const card = dereference(ref);
                if (card !== null) {
                    removeMarked(card, overlay.host?.view);
                    if (Java.cast(card, ViewGroup).indexOfChild(overlay.views.root) >= 0) throw failure('overlay_kept');
                }
                dropOverlay(overlay);
            },
            pauseMap(ref) {
                const card = dereference(ref);
                if (card !== null) pause(card);
            },
            resumeMap(ref) {
                const card = dereference(ref);
                // The card's own resume checks attachment and the lowered layout before it restarts the map.
                if (card !== null && card.isShown()) card.onResume();
            },
            open(ref, name) {
                const card = dereference(ref);
                const context = card === null ? ActivityThread.currentApplication() : card.getContext();
                const manager = context.getPackageManager();
                const intent = manager.getLaunchIntentForPackage(name);
                const component = intent?.getComponent();
                if (controller.target()?.startsWith(name + '/')) reopenAppAfter = Date.now() + 3000;
                if (!component || !launch(context, String(component.flattenToString()))) throw failure('not_launchable');
                try { onNavigation(context, name); } catch (_) { }
            }
        };
        controller = createHomeCardController(env, report);

        function cardOf(layout) {
            let parent = layout.getParent();
            for (let depth = 0; depth < 3 && parent !== null; depth++) {
                if (Card.class.isInstance(parent)) return Java.cast(parent, Card);
                if (!View.class.isInstance(parent)) return null;
                parent = Java.cast(parent, View).getParent();
            }
            return null;
        }

        let down = null;
        const touch = MapLayout.dispatchTouchEvent.overload('android.view.MotionEvent');
        hooks.push(touch);
        touch.implementation = function (event) {
            let card = null;
            try {
                const owner = cardOf(this);
                if (owner !== null && controller.handlesTap(owner)) card = owner;
            } catch (error) { report('touch', error); }
            if (card === null) return touch.call(this, event);
            try {
                const action = event.getActionMasked();
                const x = event.getRawX(), y = event.getRawY();
                if (action === 0) down = [x, y];
                else if (action === 3) down = null;
                else if (action === 1) {
                    if (within(down, x, y)) {
                        this.playSoundEffect(0);
                        controller.open(card);
                    }
                    down = null;
                }
            } catch (error) { report('tap', error); }
            // Baidu's map under the card gets no gestures while it is covered.
            return true;
        };

        // Each update from the navigator may inflate its layout anew, with the map image centred again.
        const update = HostView.updateAppWidget.overload('android.widget.RemoteViews');
        hooks.push(update);
        update.implementation = function (remote) {
            const result = update.call(this, remote);
            try {
                for (const overlay of widgetOverlays) if (overlay.views.widget.equals(this)) fillMap(overlay.views.widget);
            } catch (error) { report('widget_fill', error); }
            return result;
        };

        // The fragment resumes the card, and the card restarts Baidu's map; a covered card pauses it again.
        for (const [method, signature] of [['onResume', []], ['onAttachedToWindow', []], ['doScreenLift', ['int']]]) {
            const hook = Card[method].overload(...signature);
            hooks.push(hook);
            hook.implementation = function (...args) {
                const result = hook.call(this, ...args);
                try {
                    if (method === 'onAttachedToWindow') controller.track(this);
                    if (controller.covers(this)) pause(this);
                } catch (error) { report(method, error); }
                return result;
            };
        }

        /** The configured window, its fallback widget and its scale, as one key the timer compares. */
        function configured() {
            const app = ActivityThread.currentApplication();
            if (app === null) return null;
            const config = readConfig(app);
            return JSON.stringify([homeAppComponent(config), cardPackage(config), widgetScale(config), homeAppDpi(config)]);
        }

        function releaseForDriver(component) {
            if (!readDriverNavigatorRequest || !component?.startsWith('ru.yandex.yandexnavi/')) return;
            const app = ActivityThread.currentApplication();
            if (app === null) return;
            const request = driverNavigatorRequest(readDriverNavigatorRequest(app), Number(Clock.elapsedRealtime()));
            if (request === null || request.id === driverRequest) return;
            if (request.operation === 'open') {
                reopenAppAfter = Date.now() + 9000;
                if (!controller.releaseApp()) return;
            }
            driverRequest = request.id;
        }

        function releaseForPair(component) {
            if (!readPairRequest) return;
            const app = ActivityThread.currentApplication();
            if (app === null) return;
            const request = homeAppPairRequest(readPairRequest(app), Number(Clock.elapsedRealtime()));
            if (request === null || request.id === pairRequest) return;
            if (component === request.component || controller.target() === request.component) {
                reopenAppAfter = Math.max(reopenAppAfter, Date.now() + 5000);
                if (controller.target() === request.component && !controller.releaseApp()) return;
            }
            pairRequest = request.id;
            console.log('OVC_HOME_APP_PAIR_RELEASED ' + request.id);
        }

        function configure(key) {
            const [component, widget, percent, dpi] = key === null ? [null, null, 100, 160] : JSON.parse(key);
            if (configuredApp !== component) appFailedAt = -Infinity;
            configuredApp = component;
            appDpi = dpi;
            const nextScale = percent / 100;
            if (nextScale !== scale) {
                scale = nextScale;
                // Live: the widget keeps its id and the settings chosen in Navigator.
                for (const overlay of widgetOverlays) {
                    try { layoutWidget(overlay); } catch (error) { report('widget_scale', error); }
                }
            }
            releaseForDriver(component);
            releaseForPair(component);
            controller.configure(component ?? widget, component === null ? null : widget);
            widgetCheckedAt = widget === null ? null : Date.now();
            if (widget === null) {
                try { widgets?.release(); } catch (error) { report('widget', error); }
            }
            applied = component === null && !cleanFailedMount() ? undefined : key;
        }

        let queued = false;
        function refresh() {
            if (queued || disposed) return;
            queued = true;
            try {
                Java.scheduleOnMainThread(() => {
                    try {
                        if (disposed) return;
                        const key = configured();
                        if (key !== applied || configuredApp !== null ||
                            (widgetCheckedAt !== null && cardRetryDue(widgetCheckedAt))) configure(key);
                        else controller.refresh();
                    }
                    catch (error) { report('refresh', error); }
                    finally { queued = false; }
                });
            } catch (error) { queued = false; throw error; }
        }

        let notifications = null, notificationsFailedAt = -Infinity, shownTarget = null;
        function notificationService() {
            const binder = Java.use('android.os.ServiceManager').getService('notification');
            if (binder === null) throw failure('notification_service');
            return Java.cast(Java.use('android.app.INotificationManager$Stub').asInterface(binder),
                Java.use('android.app.INotificationManager'));
        }

        function active(name) {
            const caller = String(ActivityThread.currentApplication().getPackageName());
            const list = typeof notifications.getActiveNotificationsWithAttribution === 'function'
                ? notifications.getActiveNotificationsWithAttribution(caller, null)
                : notifications.getActiveNotifications(caller);
            const items = [];
            // A Java array: indexed, not necessarily iterable.
            for (let i = 0; i < (list?.length ?? 0); i++) {
                const record = list[i];
                if (String(record.getPackageName()) !== name) continue;
                const notification = record.getNotification();
                const extras = notification.extras.value;
                const flags = notification.flags.value;
                const text = key => extras === null ? null : extras.getCharSequence(key);
                items.push({
                    ongoing: (flags & ONGOING) !== 0, summary: (flags & GROUP_SUMMARY) !== 0,
                    postTime: Number(record.getPostTime()), notification,
                    title: text('android.title'), text: text('android.text'), sub: text('android.subText')
                });
            }
            return pickNotification(items);
        }

        function pollNotifications() {
            const name = controller.notificationPackage();
            if (name !== shownTarget) { shownTarget = name; shown = ''; }
            // Cards showing the navigator's widget need no notification text.
            if (name === null || textCards === 0) { shown = ''; return; }
            if (!cardRetryDue(notificationsFailedAt)) return;
            let item = null;
            try {
                notifications ??= notificationService();
                item = active(name);
            } catch (error) {
                report('notifications', error);
                notifications = null;
                notificationsFailedAt = Date.now();
            }
            const lines = guidanceLines(item);
            const key = item === null ? '' : JSON.stringify([item.postTime, lines]);
            if (key === shown) return;
            const notification = item === null ? null : retain(item.notification);
            try {
                Java.scheduleOnMainThread(() => {
                    const next = item === null ? null : {name, lines, notification};
                    if (disposed) { notification?.$dispose(); return; }
                    try { controller.show(next); }
                    catch (error) { report('render', error); }
                    current?.notification?.$dispose();
                    current = next;
                });
                shown = key;
            } catch (error) { notification?.$dispose(); throw error; }
        }

        timer = setInterval(() => Java.perform(() => {
            try {
                const key = configured();
                if (key !== applied || configuredApp !== null || widgetCheckedAt !== null) refresh();
            }
            catch (error) { report('refresh', error); }
        }), 1000);
        poll = setInterval(() => Java.perform(() => {
            try { pollNotifications(); }
            catch (error) { report('notifications', error); }
        }), POLL_MS);

        Java.choose('com.qinggan.app.launcher.homecard.HomeNaviCardView', {
            onMatch(card) {
                const kept = Java.retain(card);
                Java.scheduleOnMainThread(() => {
                    try { controller.track(kept); }
                    catch (error) { report('track', error); }
                    finally { kept.$dispose(); }
                });
            },
            onComplete() {
                Java.scheduleOnMainThread(() => {
                    try {
                        if (disposed) return;
                        configure(configured());
                        console.log('OVC_HOME_CARD_READY');
                    } catch (error) { report('install', error); }
                });
            }
        });
    } catch (error) {
        report('install', error);
        for (const hook of hooks) {
            try { hook.implementation = null; } catch (resetError) { report('rollback', resetError); }
        }
        if (timer !== null) clearInterval(timer);
        if (poll !== null) clearInterval(poll);
        return null;
    }
    return {
        /** Give a normal panel launch its own task before Android resolves the embedded activity. */
        releaseForLaunch(component) {
            const target = controller.target();
            if (!target?.includes('/') || target.split('/')[0] !== component.split('/')[0]) return true;
            reopenAppAfter = Date.now() + 3000;
            return controller.releaseApp();
        },
        /** UI thread only. Part of the panel's restore handshake before Controls detaches. */
        restoreAll() {
            // Re-read the configuration afterwards, even if it names the same app again.
            applied = undefined;
            shown = '';
            return controller.restoreAll();
        },
        dispose() {
            disposed = true;
            for (const hook of hooks) {
                try { hook.implementation = null; } catch (error) { report('rollback', error); }
            }
            clearInterval(timer);
            clearInterval(poll);
            Java.scheduleOnMainThread(() => {
                try { controller.restoreAll(); } catch (error) { report('rollback', error); }
                current?.notification?.$dispose();
                current = null;
            });
        }
    };
}
