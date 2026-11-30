import { createReporter } from './report.js';
import { createPanelConfigReader, driverNavigationToken } from './driver-navigation.js';

const APP = 'org.openvoyah.controls';
const NAVIGATION = APP + '.action.NAVIGATION_EVENT';
const PREVIEW_HEARTBEAT_MS = 3000;

export function sendNavigation(Java, context, fields) {
    const Intent = Java.use('android.content.Intent');
    const intent = Intent.$new(NAVIGATION);
    intent.setClassName(APP, APP + '.LocalNavigationReceiver');
    for (const [name, value] of Object.entries(fields)) {
        if (typeof value === 'string') intent.putExtra.overload('java.lang.String', 'java.lang.String').call(intent, name, value.slice(0, 120));
        if (Number.isInteger(value)) {
            const type = name === 'driverObservedAt' || name === 'routeObservedAt' ? 'long' : 'int';
            intent.putExtra.overload('java.lang.String', type).call(intent, name, value);
        }
    }
    context.sendBroadcast(intent);
}

/** A Java long arrives as an Int64 and a float is not an integer; the receiver reads an int extra. */
function distance(value, report) {
    let meters = NaN;
    try { if (value !== null && value !== undefined) meters = Math.round(Number(value)); }
    // An unconvertible value is left out, as before, so the rest of the route still reaches the display.
    catch (error) { report('distance', error); }
    return Number.isSafeInteger(meters) && meters >= 0 && meters <= 0x7fffffff ? meters : undefined;
}

export function installNavigationObserver(Java, report = createReporter('OVC_NAVIGATION_ERROR')) {
    Java.perform(() => {
        try {
            const app = Java.use('android.app.ActivityThread').currentApplication();
            if (!app) return setTimeout(() => installNavigationObserver(Java, report), 2000);
            const Cluster = Java.use('com.qinggan.cluster.service.InstrumentClusterService$ClusterManagerService');
            const update = Cluster.updateNaviInfo.overload('com.qinggan.cluster.info.NaviInfo');
            const Clock = Java.use('android.os.SystemClock');
            const elapsed = () => Number(Clock.elapsedRealtime());
            let readDriver = () => null;
            try {
                if (Java.use('android.os.Build$VERSION').SDK_INT.value === 30) {
                    const readConfig = createPanelConfigReader(Java);
                    readDriver = () => driverNavigationToken(readConfig(app));
                }
            } catch (error) { report('driver_config', error); }
            let previous = '';
            let previewRoute = null, previewTimer = null, lastPreview = -1;
            let lastToken = null, lastGuiding = false, lastPublished = -1;

            // The OEM may leave a steady maneuver unchanged. This lease tracks the observer's liveness, and ends
            // with the native route or the agent. It does not renew the driver card's callback freshness lease.
            function watchPreview(fields) {
                previewRoute = fields?.event === 'route' ? fields : null;
                if (previewRoute === null) {
                    if (previewTimer !== null) clearInterval(previewTimer);
                    previewTimer = null;
                } else if (previewTimer === null) {
                    previewTimer = setInterval(() => Java.perform(() => {
                        if (previewRoute === null) return;
                        try {
                            const at = elapsed();
                            if (lastPreview >= 0 && at - lastPreview < PREVIEW_HEARTBEAT_MS) return;
                            sendNavigation(Java, app, {...previewRoute, routeObservedAt: at, routeHeartbeat: 1});
                            lastPreview = at;
                        } catch (error) { report('preview_heartbeat', error); }
                    }), PREVIEW_HEARTBEAT_MS);
                }
            }

            update.implementation = function (info) {
                let observed = -1;
                try { observed = elapsed(); } catch (error) { report('driver_config', error); }
                const result = update.call(this, info);
                try {
                    const guidance = info && info.getGuideState();
                    const status = guidance ? String(guidance.name()) : '';
                    const active = status === 'GUIDING' || status === 'START' || status === 'SIMULATING';
                    const fields = active ? {
                        event: 'route',
                        road: String(info.getCurrentRoadName() || ''),
                        nextRoad: String(info.getTurnRoadName() || ''),
                        meters: distance(info.getNextDistance(), report)
                    } : {event: 'end'};
                    watchPreview(fields);
                    const fingerprint = JSON.stringify(fields);
                    let token = null;
                    try { token = readDriver(); } catch (error) { report('driver_config', error); }
                    // Simulations and launch labels still have their existing preview behavior.
                    const guiding = status === 'GUIDING';
                    const driverUpdate = token !== null && observed >= 0 && observed >= lastPublished &&
                        (token !== lastToken || guiding !== lastGuiding || (guiding && observed - lastPublished >= 1000));
                    const previewUpdate = fingerprint !== previous;
                    if (previewUpdate || driverUpdate) {
                        const at = previewUpdate && observed >= 0 ? Math.max(observed, lastPreview) : -1;
                        const preview = at >= 0 ? {...fields, routeObservedAt: at} : fields;
                        sendNavigation(Java, app, driverUpdate ? {...preview, driverToken: token,
                            driverObservedAt: observed, driverGuiding: guiding ? 1 : 0, driverOnly: previewUpdate ? 0 : 1} : preview);
                        if (previewUpdate) { previous = fingerprint; lastPreview = at; }
                        if (driverUpdate) { lastToken = token; lastGuiding = guiding; lastPublished = observed; }
                    }
                    if (token === null) lastToken = null;
                } catch (error) {
                    watchPreview(null);
                    report('event', error);
                }
                return result;
            };
            console.log('OVC_NAVIGATION_READY');
        } catch (error) { report('install', error); }
    });
}
