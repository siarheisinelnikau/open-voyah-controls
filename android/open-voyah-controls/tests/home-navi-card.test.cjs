const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = ['report.js', 'action-preflight.js', 'home-app-card.js', 'home-navi-card.js'].map(file => fs.readFileSync(path.join(__dirname, '../hooks', file), 'utf8')
    .replace(/^import .*;$/gm, '').replace(/^export /gm, '')).join('\n');

function load(extra = {}) {
    const logs = [];
    const context = {console: {log: line => logs.push(line)}, setInterval: () => 0, clearInterval() {}, ...extra};
    const adapter = extra.appCard ? '\ncreateHomeAppCard = () => appCard;' : '';
    const api = vm.runInNewContext(source + adapter + '\n({cardPackage, homeAppComponent, homeAppDpi, homeAppPairRequest, canHostHomeApp, pickNotification, guidanceLines, createHomeCardController,' +
        ' installHomeNavigationCard, createReporter, CARD_MARK, pickWidget, widgetScale})', context);
    return {api, logs};
}

const NAVI = 'ru.yandex.yandexnavi';

test('Home can reuse one central task and leaves tasks on other displays or in other apps alone', () => {
    const {canHostHomeApp} = load().api;
    assert.equal(canHostHomeApp([]), true);
    assert.equal(canHostHomeApp([0]), true);
    for (const displays of [[1], [5], [-1], [0, 5], [0, 0]]) assert.equal(canHostHomeApp(displays), false);
});

test('only a launch component can select the live card and restoration always wins', () => {
    const {homeAppComponent} = load().api;
    const component = NAVI + '/.NavigatorActivity';
    assert.equal(homeAppComponent({schema: 1, homeCard: {component}}), component);
    assert.equal(homeAppComponent({schema: 1, restoreIcons: 'restore', homeCard: {component}}), null);
    for (const invalid of [NAVI, 'a.b/.x;invalid', 'org.openvoyah.controls/.MainActivity', 'com.qinggan.app.launcher/.Home']) {
        assert.equal(homeAppComponent({schema: 1, homeCard: {component: invalid}}), null);
    }
});

test('embedded app density defaults independently of widget scale', () => {
    const {homeAppDpi} = load().api;
    assert.equal(homeAppDpi({homeCard: {scale: 150}}), 160);
    assert.equal(homeAppDpi({homeCard: {scale: 150, dpi: 120}}), 120);
    for (const dpi of [0, 105, 330, '200']) assert.equal(homeAppDpi({homeCard: {dpi}}), 160);
});

test('the Home card accepts only a current pair handoff for a valid component', () => {
    const {homeAppPairRequest} = load().api;
    const component = NAVI + '/.NavigatorActivity';
    const request = {schema: 1, id: 'a'.repeat(32), expires: 7000, component};
    assert.equal(homeAppPairRequest(JSON.stringify(request), 1000)?.component, component);
    assert.equal(homeAppPairRequest(JSON.stringify(request), 7001), null);
    assert.equal(homeAppPairRequest(JSON.stringify(request), 999), null);
    assert.equal(homeAppPairRequest(JSON.stringify({...request, component: 'org.openvoyah.controls/.MainActivity'}), 1000), null);
    assert.equal(homeAppPairRequest(JSON.stringify({...request, id: 'unexpected'}), 1000), null);
});

test('only a valid package outside a restore request replaces the factory card', () => {
    const {cardPackage} = load().api;
    assert.equal(cardPackage({schema: 1, homeCard: {package: NAVI}}), NAVI);
    // Independent of the panel assignments switch.
    assert.equal(cardPackage({schema: 1, enabled: false, homeCard: {package: NAVI}}), NAVI);
    assert.equal(cardPackage({schema: 1, enabled: false, restoreIcons: 'a'.repeat(32), homeCard: {package: NAVI}}), null);
    assert.equal(cardPackage({schema: 2, homeCard: {package: NAVI}}), null);
    for (const name of ['', 'navi', 'ru.yandex.yandexnavi;rm', 'ru..x', '1ru.x', 'ru.' + 'x'.repeat(130), 7, null]) {
        assert.equal(cardPackage({schema: 1, homeCard: {package: name}}), null, String(name));
    }
    assert.equal(cardPackage({schema: 1}), null);
    assert.equal(cardPackage(null), null);
});

test('the newest ongoing navigator notification wins and group summaries never show', () => {
    const {pickNotification} = load().api;
    const item = (id, ongoing, postTime, summary = false) => ({id, ongoing, postTime, summary});
    assert.equal(pickNotification([]), null);
    assert.equal(pickNotification([item('a', false, 5), item('b', true, 1), item('c', true, 3)]).id, 'c');
    assert.equal(pickNotification([item('a', false, 5), item('b', false, 9)]).id, 'b');
    assert.equal(pickNotification([item('s', true, 9, true), item('a', false, 1)]).id, 'a');
    assert.equal(pickNotification([item('s', true, 9, true)]), null);
});

test('guidance lines are trimmed, bounded and absent without text', () => {
    const {guidanceLines} = load().api;
    assert.deepEqual({...guidanceLines({title: ' 300 m\n', text: 'Tverskaya  street', sub: null})},
        {title: '300 m', text: 'Tverskaya street', sub: ''});
    const long = guidanceLines({title: 'x'.repeat(200)});
    assert.equal(long.title.length, 80);
    assert.ok(long.title.endsWith('…'));
    assert.equal(guidanceLines({title: ' ', text: '', sub: null}), null);
    assert.equal(guidanceLines(null), null);
});

test('the tallest navigator widget nearest the card ratio is chosen', () => {
    const {pickWidget} = load().api;
    // Yandex Navigator's traffic widgets on the unit, in dp; the card is 576 x 652.
    const sizes = [[180, 40], [110, 110], [180, 110], [320, 40], [320, 110]].map(([minWidth, minHeight]) => ({minWidth, minHeight}));
    assert.deepEqual({...pickWidget(sizes, 576 / 652)}, {minWidth: 110, minHeight: 110});
    assert.deepEqual({...pickWidget(sizes, 3)}, {minWidth: 320, minHeight: 110});
    assert.equal(pickWidget([], 1), null);
    assert.equal(pickWidget([{minWidth: 0, minHeight: 10}], 1), null);
});

function fakeEnv(options = {}) {
    const calls = [];
    const state = {launchable: new Set([NAVI]), orphans: new Map(), failAdd: false, failRemove: false, dead: new Set()};
    const env = {
        same: (handle, card) => handle.card === card,
        keep: card => ({card}),
        alive: handle => !state.dead.has(handle.card),
        forget: entry => calls.push(['forget', entry.card.card]),
        launchable: name => state.launchable.has(name),
        removeOrphans(handle) {
            const count = state.orphans.get(handle.card) ?? 0;
            state.orphans.delete(handle.card);
            calls.push(['orphans', handle.card, count]);
            return count;
        },
        addOverlay(handle, name) {
            if (state.failAdd) throw new Error('java.lang.IllegalStateException: add');
            calls.push(['add', handle.card, name]);
            return {name, card: handle.card};
        },
        render: (overlay, model) => calls.push(['render', overlay.card, model?.lines?.title ?? null]),
        removeOverlay(handle) {
            if (state.failRemove) throw new Error('java.lang.IllegalStateException: remove');
            calls.push(['remove', handle.card]);
        },
        pauseMap: handle => calls.push(['pause', handle.card]),
        resumeMap: handle => calls.push(['resume', handle.card]),
        open: (handle, name) => calls.push(['open', handle.card, name]),
        ...options
    };
    const {api, logs} = load();
    const controller = api.createHomeCardController(env, api.createReporter('OVC_HOME_CARD_ERROR'));
    return {controller, calls, state, logs};
}

test('a configured launchable navigator covers every card, pauses Baidu and opens on a tap', () => {
    const {controller, calls} = fakeEnv();
    controller.track('card1');
    assert.deepEqual(calls.splice(0), [['orphans', 'card1', 0]]);
    controller.configure(NAVI);
    assert.deepEqual(calls.splice(0), [['add', 'card1', NAVI], ['render', 'card1', null], ['pause', 'card1']]);
    controller.track('card2');
    controller.track('card2');
    assert.deepEqual(calls.splice(0), [['orphans', 'card2', 0], ['add', 'card2', NAVI], ['render', 'card2', null], ['pause', 'card2']]);
    assert.equal(controller.covers('card1'), true);
    assert.equal(controller.covers('other'), false);
    assert.equal(controller.open('card2'), true);
    assert.equal(controller.open('other'), false);
    assert.deepEqual(calls.splice(0), [['open', 'card2', NAVI]]);

    controller.show({name: NAVI, lines: {title: '300 m'}});
    assert.deepEqual(calls.splice(0), [['render', 'card1', '300 m'], ['render', 'card2', '300 m']]);
    // A card created later shows the current guidance at once.
    controller.track('card3');
    assert.deepEqual(calls.splice(0), [['orphans', 'card3', 0], ['add', 'card3', NAVI], ['render', 'card3', '300 m'], ['pause', 'card3']]);
});

test('turning the setting off restores and resumes the factory cards', () => {
    const {controller, calls} = fakeEnv();
    controller.track('card1');
    controller.configure(NAVI);
    calls.length = 0;
    controller.configure(NAVI);
    assert.deepEqual(calls, []);
    controller.configure(null);
    assert.deepEqual(calls.splice(0), [['remove', 'card1'], ['resume', 'card1']]);
    assert.equal(controller.covers('card1'), false);
    assert.equal(controller.open('card1'), false);
    assert.equal(controller.covering(), false);
});

test('an embedded window owns its own gestures and restores the factory map when the task disappears', () => {
    const component = NAVI + '/.NavigatorActivity';
    let running = true;
    const {controller, calls, state} = fakeEnv({
        addOverlay: handle => ({host: true, card: handle.card}),
        updateOverlay: () => running
    });
    controller.track('card1');
    state.launchable.add(component);
    controller.configure(component);
    assert.equal(controller.covers('card1'), true);
    assert.equal(controller.handlesTap('card1'), false);
    assert.equal(controller.open('card1'), false);
    running = false;
    calls.length = 0;
    controller.configure(component);
    assert.deepEqual(calls, [['remove', 'card1'], ['resume', 'card1']]);
    assert.equal(controller.covers('card1'), false);
});

test('releasing the live window leaves its widget in place and keeps the widget tap available', () => {
    const component = NAVI + '/.NavigatorActivity';
    const overlay = {host: {type: 'window'}, card: 'card1'};
    const {controller, calls, state} = fakeEnv({
        addOverlay: (_, name, fallback) => {
            assert.equal(name, component);
            assert.equal(fallback, NAVI);
            return overlay;
        },
        releaseApp: item => {
            assert.equal(item, overlay);
            item.host = null;
        }
    });
    state.launchable.add(component);
    controller.track('card1');
    controller.configure(component, NAVI);
    calls.length = 0;
    assert.equal(controller.notificationPackage(), NAVI);
    assert.equal(controller.handlesTap('card1'), false);
    assert.equal(controller.releaseApp(), true);
    assert.equal(controller.covers('card1'), true);
    assert.equal(controller.handlesTap('card1'), true);
    assert.equal(controller.open('card1'), true);
    assert.deepEqual(calls, [['open', 'card1', NAVI]]);
});

test('a missing navigator keeps the factory card', () => {
    const {controller, calls, state} = fakeEnv();
    state.launchable.clear();
    controller.track('card1');
    controller.configure(NAVI);
    assert.deepEqual(calls.splice(0), [['orphans', 'card1', 0]]);
    assert.equal(controller.target(), null);
    state.launchable.add(NAVI);
    controller.configure(NAVI);
    assert.equal(controller.covers('card1'), true);
});

test('the restore handshake reports a card it could not restore and stays honest', () => {
    const {controller, calls, state, logs} = fakeEnv();
    controller.track('card1');
    controller.configure(NAVI);
    state.failRemove = true;
    assert.equal(controller.restoreAll(), false);
    assert.equal(controller.covers('card1'), true);
    assert.deepEqual(logs, ['OVC_HOME_CARD_ERROR stage=restore kind=IllegalStateException']);
    state.failRemove = false;
    calls.length = 0;
    assert.equal(controller.restoreAll(), true);
    assert.deepEqual(calls, [['remove', 'card1'], ['resume', 'card1']]);
    assert.equal(controller.restoreAll(), true);
});

test('a failed overlay leaves the factory card and is reported once', () => {
    const {controller, calls, state, logs} = fakeEnv();
    state.failAdd = true;
    controller.track('card1');
    controller.configure(NAVI);
    controller.configure(NAVI);
    assert.equal(controller.covers('card1'), false);
    assert.deepEqual(calls.filter(call => call[0] === 'pause'), []);
    assert.deepEqual(logs, ['OVC_HOME_CARD_ERROR stage=apply kind=IllegalStateException']);
});

test('an overlay left by an earlier agent is removed and the factory map resumed', () => {
    const {controller, calls, state} = fakeEnv();
    state.orphans.set('card1', 1);
    controller.track('card1');
    assert.deepEqual(calls.splice(0), [['orphans', 'card1', 1], ['resume', 'card1']]);
    controller.configure(NAVI);
    state.orphans.set('card2', 1);
    controller.track('card2');
    // Covered again right away, so Baidu is not restarted in between.
    assert.deepEqual(calls.splice(0).filter(call => call[1] === 'card2'),
        [['orphans', 'card2', 1], ['add', 'card2', NAVI], ['render', 'card2', null], ['pause', 'card2']]);
});

test('collected cards are forgotten on the next configuration', () => {
    const {controller, calls, state} = fakeEnv();
    controller.track('card1');
    controller.configure(NAVI);
    state.dead.add('card1');
    calls.length = 0;
    controller.configure(null);
    assert.deepEqual(calls, [['forget', 'card1']]);
    assert.equal(controller.covering(), false);
});

// Adapter: the factory classes and views as plain objects.
function adapterHarness(options = {}) {
    const timers = [];
    let now = 0;
    let suspended = 0;
    const hooks = {};
    const events = [];
    const config = {value: options.config ?? {schema: 1, homeCard: {package: NAVI}}};
    const notifications = {list: options.notifications ?? []};
    function hook(name) {
        hooks[name] = {implementation: null, call(self, ...args) { events.push(['original', name]); return name === 'touch' ? 'factory' : undefined; }};
        return hooks[name];
    }
    function view(kind, extra = {}) {
        return {
            kind, children: [], tag: null, visibility: 0, text: null,
            setTag(tag) { this.tag = tag; }, getTag() { return this.tag; },
            setBackground(value) { this.background = value; }, setClipToOutline() {}, setClickable(value) { this.clickable = value; },
            setOrientation() {}, setGravity() {}, setPadding() {}, setScaleType() {},
            setTextSize() {}, setTextColor() {}, setMaxLines() {}, setEllipsize() {}, setTypeface() {},
            setText: {overload: () => ({call(target, value) { target.text = value; }})},
            setVisibility(value) { this.visibility = value; }, getVisibility() { return this.visibility; },
            setContentDescription(value) { this.description = value; },
            setImageDrawable(value) { this.drawable = value; },
            addView(child) {
                this.children.push(child);
                child.parent = this;
                if (options.failMount && child.embedded) throw Error('window attachment failed');
            },
            removeAllViews() { this.children = []; },
            getChildCount() { return this.children.length; }, getChildAt(i) { return this.children[i]; },
            removeViewAt(i) { this.children.splice(i, 1)[0].parent = null; },
            removeView(child) { const i = this.indexOfChild(child); if (i >= 0) this.removeViewAt(i); },
            indexOfChild(child) { return this.children.indexOf(child); },
            getContext: () => appContext, equals(other) { return other === this; }, $dispose() {},
            getParent() { return this.parent ?? null; },
            isAttachedToWindow() { return this.getParent()?.isAttachedToWindow() ?? false; },
            ...extra
        };
    }
    const packages = {
        getLaunchIntentForPackage: name => name === NAVI && !options.noNavigator
            ? {getComponent: () => ({flattenToString: () => NAVI + '/.core.NavigatorActivity'})} : null,
        getApplicationIcon: {overload: () => ({call: () => 'app-icon'})},
        getApplicationInfo: {overload: () => ({call: () => 'info'})},
        getApplicationLabel: () => 'Yandex Navigator',
        getResourcesForApplication: {overload: type => ({call(manager, name) {
            assert.equal(type, 'java.lang.String');
            return {getIdentifier: (entry, kind, pkg) => entry === 'traffic_widget_map_view' && kind === 'id' && pkg === NAVI
                && !options.noMapView ? 0x7f0b0042 : 0};
        }})}
    };
    const appContext = {
        getPackageManager: () => packages, getPackageName: () => 'com.qinggan.app.launcher',
        getResources: () => ({getIdentifier: () => 0, getDimension: () => 0, getDisplayMetrics: () => ({density: {value: 1}}),
            getConfiguration: () => 'config'}),
        createConfigurationContext(config) { assert.equal(config, 'config'); return plainContext; },
        sendBroadcast(intent) { widget.broadcasts.push(intent); }
    };
    // A context without the activity's view factories, for the widget's RemoteViews.
    const plainContext = {plain: true};
    const card = view('card', {isCard: true, isAttachedToWindow: () => true, isShown: () => true,
        width: options.width ?? 576, height: options.height ?? 652, position: [144, 52],
        isLayoutRequested: () => false,
        getLocationInWindow(out) { [out[0], out[1]] = this.position; },
        screenState: 2, getDisplay() { return {getDisplayId: () => 0, getState: () => this.screenState}; },
        getWindowVisibility: () => 0, hasWindowFocus: () => true,
        getWidth() { return this.width; }, getHeight() { return this.height; },
        onResume() { events.push(['card_resume']); }});
    const widget = {providers: options.widgets ?? [], bound: new Map(options.bound ?? []), next: 7, created: 0, refuse: options.refuseBind === true,
        listening: false, deleted: [], hostDeleted: 0, sizes: [], contexts: [], broadcasts: [], maps: []};
    const widgetHost = {
        getAppWidgetIds: () => [...widget.bound.keys()],
        allocateAppWidgetId: () => widget.next++,
        deleteAppWidgetId(id) { widget.deleted.push(id); widget.bound.delete(id); },
        startListening() { widget.listening = true; }, stopListening() { widget.listening = false; },
        deleteHost() { widget.hostDeleted++; widget.bound.clear(); },
        createView(context, id, info) {
            widget.contexts.push(context);
            widget.created++;
            // The navigator's map image, centred and unscaled as its layout declares it.
            const map = view('image', {isImage: true, scaleType: 'center', setScaleType(value) { this.scaleType = value; }});
            widget.maps.push(map);
            return view('widget', {id, info, updateAppWidgetSize(options, ...size) { widget.sizes.push(size); },
                findViewById: found => found === 0x7f0b0042 ? map : null,
                setLayoutParams(params) { this.params = params; }, setPivotX(x) { this.pivot = [x, this.pivot?.[1]]; },
                setPivotY(y) { this.pivot = [this.pivot?.[0], y]; }, setScaleX(x) { this.scale = [x, this.scale?.[1]]; },
                setScaleY(y) { this.scale = [this.scale?.[0], y]; }});
        },
        $dispose() {}
    };
    const largeBdNavi = view('frame');
    const mapLayout = view('map');
    card.addView(largeBdNavi);
    largeBdNavi.addView(mapLayout);
    const launched = [];
    const classes = {
        'com.qinggan.app.launcher.homecard.HomeNaviCardView': {
            class: {isInstance: value => value?.isCard === true},
            onResume: {overload: () => hook('onResume')}, onAttachedToWindow: {overload: () => hook('onAttachedToWindow')},
            doScreenLift: {overload: () => hook('doScreenLift')}
        },
        'com.baidu.widgetmap.MapWidgetLayout': {dispatchTouchEvent: {overload: () => hook('touch')}},
        'com.baidu.widgetmap.MapWidgetManager': {getInstance: () => ({onPause() { events.push(['baidu_pause']); }})},
        'android.view.View': {class: {isInstance: value => typeof value?.getParent === 'function'}},
        'android.view.ViewGroup': {},
        'android.widget.FrameLayout': {$new: () => view('frame'), class: {isInstance: child => child.kind === 'frame'}},
        'android.widget.FrameLayout$LayoutParams': {$new: (w, h) => ({w, h})},
        'android.widget.LinearLayout': {$new: () => view('column')},
        'android.widget.LinearLayout$LayoutParams': {$new: (w, h) => ({w, h, bottomMargin: {value: 0}})},
        'android.widget.ImageView': {$new: () => view('image'), class: {isInstance: value => value?.isImage === true}},
        'android.widget.ImageView$ScaleType': {FIT_CENTER: {value: 'fit'}, CENTER_CROP: {value: 'crop'}},
        'android.widget.TextView': {$new: () => view('text')},
        'android.text.TextUtils$TruncateAt': {END: {value: 'end'}},
        'android.graphics.Typeface': {DEFAULT_BOLD: {value: 'bold'}},
        'android.graphics.drawable.GradientDrawable': {$new: () => ({setColor() {}, setCornerRadius() {}})},
        'java.lang.String': {$new: value => value},
        'java.lang.ref.WeakReference': {$new: referent => ({get: () => referent, $dispose() {}})},
        'android.app.ActivityThread': {currentApplication: () => appContext},
        'android.os.Build$VERSION': {SDK_INT: {value: 28}},
        'android.os.ServiceManager': {getService: () => 'binder'},
        'android.app.INotificationManager$Stub': {asInterface: () => ({
            getActiveNotificationsWithAttribution(caller) {
                assert.equal(caller, 'com.qinggan.app.launcher');
                if (options.notificationsDenied) throw new Error('java.lang.SecurityException: denied');
                return notifications.list;
            }
        })},
        'android.app.INotificationManager': {},
        'android.appwidget.AppWidgetHostView': {updateAppWidget: {overload: () => hook('updateAppWidget')}},
        'android.content.Intent': {$new: {overload: type => ({call(cls, action) {
            assert.equal(type, 'java.lang.String');
            return {action, setComponent(component) { this.component = component; },
                putExtra: {overload: (...types) => ({call(intent, key, value) { intent.extras = {...intent.extras, [key]: [types, value]}; }})}};
        }})}},
        'android.appwidget.AppWidgetHost': {$new(app, id) { widget.hostId = id; return widgetHost; }},
        'android.appwidget.AppWidgetProviderInfo': {},
        'android.os.Bundle': {$new: () => ({})},
        'android.appwidget.AppWidgetManager': {getInstance: () => ({
            getInstalledProvidersForPackage(name) {
                const list = name === NAVI ? widget.providers : [];
                return {size: () => list.length, get: i => list[i]};
            },
            getAppWidgetInfo: id => widget.bound.get(id) ?? null,
            bindAppWidgetIdIfAllowed: {overload: () => ({call(manager, id, provider) {
                if (widget.refuse) return false;
                widget.bound.set(id, widget.providers.find(info => info.provider.value === provider));
                return true;
            }})}
        })}
    };
    const activities = {windows: [], starts: 0, startErrors: options.startErrors ?? 0, taskDisplays: []};
    if (options.android11) {
        const component = {getPackageName: () => NAVI};
        const manager = {
            getRunningTasks: () => ({size: () => activities.taskDisplays.length, get: i => ({display: activities.taskDisplays[i],
                numActivities: {value: 1}, baseActivity: {value: component}, topActivity: {value: component}})}),
            isActivityStartAllowedOnDisplay: () => true
        };
        appContext.getSystemService = () => manager;
        packages.resolveActivity = () => ({activityInfo: {value: {enabled: {value: true}, exported: {value: true},
            permission: {value: null}, applicationInfo: {value: {enabled: {value: true}, flags: {value: 0}, uid: {value: 1234}}}}}});
        classes['android.content.Intent'].makeMainActivity = () => ({getComponent: () => component});
        Object.assign(classes, {
            'android.os.Build$VERSION': {SDK_INT: {value: 30}},
            'android.os.SystemClock': {elapsedRealtime: () => now, uptimeMillis: () => now - suspended},
            'android.os.Process': {myUid: () => 1000},
            'android.app.ActivityManager': {class: {}},
            'android.app.ActivityManager$RunningTaskInfo': {class: {getField: () => ({getInt: task => task.display})}},
            'android.content.ComponentName': {unflattenFromString: () => component},
            'android.view.SurfaceView': {class: {isInstance: child => child.kind === 'surface'}},
            'android.app.ActivityView': {class: {isInstance: child => child.kind === 'activity'}, $new() {
                const window = view('activity', {display: null, displayState: 2, releases: 0, locations: [], sizes: [], setCornerRadius() {},
                    setAlpha(value) { this.alpha = value; },
                    onLocationChanged() { this.locations.push([...surface.position]); },
                    getVirtualDisplay() {
                        return this.display === null ? null : {
                            getDisplay: () => ({getDisplayId: () => this.display, isValid: () => true, getState: () => this.displayState}),
                            resize: (...size) => this.sizes.push(size)
                        };
                    },
                    startActivity: {overload: () => ({call() {
                        activities.starts++;
                        if (activities.startErrors > 0) {
                            activities.startErrors--;
                            throw Error('java.lang.IllegalStateException: display not ready');
                        }
                    }})},
                    release() { this.releases++; activities.taskDisplays = activities.taskDisplays.filter(id => id !== this.display); }});
                const surface = view('surface', {position: [...card.position], generation: 1, valid: true,
                    setZOrderOnTop() {}, isLayoutRequested: () => false,
                    getWidth: () => card.width, getHeight: () => card.height,
                    getLocationInWindow(out) { [out[0], out[1]] = this.position; },
                    getHolder() { return {getSurface: () => ({isValid: () => this.valid, getGenerationId: () => this.generation})}; }});
                window.addView(surface);
                activities.windows.push(window);
                return window;
            }}
        });
    }
    const Java = {
        use(name) {
            if (options.missing === name) throw new Error('java.lang.ClassNotFoundException: ' + name);
            assert.ok(classes[name], name);
            return classes[name];
        },
        cast: value => value, retain: value => value, array: (type, values) => ({type, values}), perform: fn => fn(),
        scheduleOnMainThread(fn) {
            if (options.failSchedule) throw Error('UI temporarily unavailable');
            fn();
        },
        choose(name, callbacks) { callbacks.onMatch(card); callbacks.onComplete(); }
    };
    const {api, logs} = load({setInterval: (fn, ms) => { timers.push({fn, ms}); return timers.length; },
        Date: {now: () => now}, appCard: options.appCard});
    if (options.orphanDisplay) {
        const oldRoot = view('frame');
        oldRoot.setTag(api.CARD_MARK);
        const oldApp = classes['android.app.ActivityView'].$new();
        oldApp.display = options.orphanDisplay;
        activities.taskDisplays.push(oldApp.display);
        oldRoot.addView(oldApp);
        card.addView(oldRoot);
    }
    const result = api.installHomeNavigationCard(Java, {
        readConfig: () => config.value,
        launch: (context, component) => { launched.push(component); return true; },
        onNavigation: (context, name) => events.push(['navigation', name])
    });
    const overlay = () => card.children.find(child => child.tag === api.CARD_MARK) ?? null;
    const touch = (action, x, y) => hooks.touch.implementation.call(mapLayout, {
        getActionMasked: () => action, getRawX: () => x, getRawY: () => y
    });
    mapLayout.playSoundEffect = () => events.push(['sound']);
    return {api, logs, result, card, overlay, hooks, events, launched, config, timers, touch, notifications, mapLayout, widget, activities,
        advance(ms) { now += ms; }, sleep(ms) { now += ms; suspended += ms; }};
}

test('the adapter covers the live card, announces readiness and pauses Baidu', () => {
    const h = adapterHarness();
    assert.ok(h.result);
    assert.deepEqual(h.logs, ['OVC_HOME_CARD_READY']);
    const overlay = h.overlay();
    assert.ok(overlay);
    assert.equal(overlay.clickable, false);
    assert.equal(overlay.description, 'Yandex Navigator');
    const [column] = overlay.children;
    const [icon, title, text] = column.children;
    assert.equal(icon.drawable, 'app-icon');
    assert.equal(title.text, 'Yandex Navigator');
    assert.equal(text.visibility, 8);
    assert.ok(h.events.some(event => event[0] === 'baidu_pause'));
});

test('a tap on the covered card opens the navigator and Baidu sees no gesture', () => {
    const h = adapterHarness();
    h.events.length = 0;
    assert.equal(h.touch(0, 100, 100), true);
    assert.equal(h.touch(2, 104, 103), true);
    assert.equal(h.touch(1, 105, 104), true);
    assert.deepEqual(h.launched, [NAVI + '/.core.NavigatorActivity']);
    assert.deepEqual(h.events, [['sound'], ['navigation', NAVI]]);
    // A drag is not a tap.
    h.touch(0, 100, 100);
    h.touch(1, 140, 100);
    assert.equal(h.launched.length, 1);
});

test('without the setting the factory touch path and map run unchanged', () => {
    const h = adapterHarness({config: {schema: 1, enabled: true}});
    assert.equal(h.overlay(), null);
    assert.equal(h.touch(1, 0, 0), 'factory');
    assert.deepEqual(h.events.filter(event => event[0] === 'baidu_pause'), []);
});

test('the card resume path pauses Baidu again while covered', () => {
    const h = adapterHarness();
    h.events.length = 0;
    h.hooks.onResume.implementation.call(h.card);
    assert.deepEqual(h.events, [['original', 'onResume'], ['baidu_pause']]);
});

test('turning the setting off restores the factory card on the next check', () => {
    const h = adapterHarness();
    h.config.value = {schema: 1, enabled: false};
    h.events.length = 0;
    h.timers.find(timer => timer.ms === 1000).fn();
    assert.equal(h.overlay(), null);
    assert.equal(h.card.children.length, 1);
    assert.deepEqual(h.events, [['card_resume']]);
});

test('the navigator notification fills the card and its removal brings the tile back', () => {
    const notification = (title, text, flags = 2, postTime = 1) => ({
        getPackageName: () => NAVI, getPostTime: () => postTime,
        getNotification: () => ({flags: {value: flags}, contentView: {value: null}, getLargeIcon: () => ({loadDrawable: () => 'arrow'}),
            extras: {value: {getCharSequence: key => ({'android.title': title, 'android.text': text})[key] ?? null}}})
    });
    const h = adapterHarness({notifications: [notification('300 m', 'Tverskaya street')]});
    const poll = h.timers.find(timer => timer.ms === 2000).fn;
    poll();
    const [icon, title, text, sub] = h.overlay().children[0].children;
    assert.equal(title.text, '300 m');
    assert.equal(text.text, 'Tverskaya street');
    assert.equal(sub.visibility, 8);
    assert.equal(icon.drawable, 'arrow');
    h.notifications.list = [];
    poll();
    assert.equal(title.text, 'Yandex Navigator');
    assert.equal(icon.drawable, 'app-icon');
});

test('denied notification access keeps the tile and is reported once', () => {
    const options = {notificationsDenied: true};
    const h = adapterHarness(options);
    const poll = h.timers.find(timer => timer.ms === 2000).fn;
    poll();
    poll();
    assert.deepEqual(h.logs.filter(line => line.startsWith('OVC_HOME_CARD_ERROR')),
        ['OVC_HOME_CARD_ERROR stage=notifications kind=SecurityException']);
    assert.equal(h.overlay().children[0].children[1].text, 'Yandex Navigator');
    options.notificationsDenied = false;
    h.notifications.list = [{getPackageName: () => NAVI, getPostTime: () => 12, getNotification: () => ({
        flags: {value: 2}, getLargeIcon: () => null, extras: {value: {getCharSequence: key => key === 'android.title' ? '300 m' : null}}
    })}];
    h.advance(30_000);
    poll();
    assert.equal(h.overlay().children[0].children[1].text, '300 m');
});

test('restoreAll is the detach handshake and dispose unhooks everything', () => {
    const h = adapterHarness();
    assert.equal(h.result.restoreAll(), true);
    assert.equal(h.overlay(), null);
    h.result.dispose();
    for (const name of ['touch', 'updateAppWidget', 'onResume', 'onAttachedToWindow', 'doScreenLift']) assert.equal(h.hooks[name].implementation, null);
});

test('a launcher without the factory card reports it and installs nothing', () => {
    const h = adapterHarness({missing: 'com.baidu.widgetmap.MapWidgetLayout'});
    assert.equal(h.result, null);
    assert.deepEqual(h.logs, ['OVC_HOME_CARD_ERROR stage=install kind=ClassNotFoundException']);
    assert.equal(h.hooks.onResume?.implementation ?? null, null);
    assert.equal(h.overlay(), null);
});

const provider = (name, minWidth, minHeight) => ({minWidth: {value: minWidth}, minHeight: {value: minHeight},
    provider: {value: {name, equals(other) { return other?.name === name; }}}});
const TRAFFIC = [provider('2x1', 180, 40), provider('2x2', 110, 110), provider('5x2', 320, 110)];

function embeddedNavigator(options = {}) {
    const config = {schema: 1, homeCard: {package: NAVI, component: NAVI + '/.NavigatorActivity'}};
    const h = adapterHarness({android11: true, widgets: TRAFFIC, config, ...options});
    h.refresh = h.timers.find(timer => timer.ms === 1000).fn;
    h.refresh();
    return h;
}

test('a delayed Home surface and a late poll can still reveal the first Navigator launch over its widget', () => {
    const h = embeddedNavigator();
    const [column, widget, app] = h.overlay().children;
    assert.equal(column.visibility, 8);
    h.advance(6000); h.refresh();
    assert.equal(h.activities.starts, 0);
    app.display = 9;
    h.advance(2000); h.refresh();
    h.refresh(); h.refresh();
    assert.equal(h.activities.starts, 1);
    h.advance(7000); h.refresh();
    assert.equal(widget.visibility, 0);
    assert.equal(app.alpha, 0);
    assert.equal(app.releases, 0);
    h.activities.taskDisplays = [app.display];
    h.advance(9000); h.refresh();
    assert.equal(app.alpha, 1);
    assert.equal(widget.visibility, 4);
    assert.equal(h.activities.starts, 1);
    assert.equal(app.releases, 0);
});

test('Home retries an expired launch on the same widget and leaves Navigator on another display alone', () => {
    const h = embeddedNavigator();
    const [, widget, first] = h.overlay().children;
    first.display = 9;
    h.refresh(); h.refresh(); h.refresh();
    h.advance(15_000); h.refresh();
    assert.equal(first.releases, 1);
    assert.equal(widget.visibility, 0);
    h.activities.taskDisplays = [1];
    h.advance(30_000); h.refresh();
    assert.equal(h.activities.windows.length, 1);
    h.activities.taskDisplays = [];
    h.refresh();
    const second = h.activities.windows[1];
    second.display = 10;
    h.refresh(); h.refresh(); h.refresh();
    h.activities.taskDisplays = [second.display];
    h.refresh();
    assert.equal(widget.visibility, 4);
    assert.equal(h.widget.created, 1);
    assert.equal(h.activities.starts, 2);
});

test('Home releases a previous session’s nested window and recreates its own layer if the launcher removes it', () => {
    const h = embeddedNavigator({orphanDisplay: 8});
    const [oldApp, app] = h.activities.windows;
    assert.equal(oldApp.releases, 1);
    const oldRoot = h.overlay();
    app.display = 9;
    h.refresh(); h.refresh(); h.refresh();
    h.activities.taskDisplays = [app.display];
    h.refresh();
    assert.equal(app.alpha, 1);
    h.card.removeView(oldRoot);
    h.refresh();
    assert.equal(app.releases, 1);
    h.refresh(); h.refresh();
    const newRoot = h.overlay();
    assert.notEqual(newRoot, oldRoot);
    const [, widget, replacement] = newRoot.children;
    replacement.display = 10;
    h.refresh(); h.refresh(); h.refresh();
    h.activities.taskDisplays = [replacement.display];
    h.refresh();
    assert.equal(replacement.alpha, 1);
    assert.equal(widget.visibility, 4);
});

test('Home waits for the map surface to enter the card and restores the widget during relayout', () => {
    const h = embeddedNavigator();
    const [, widget, app] = h.overlay().children;
    const surface = app.getChildAt(0);
    app.display = 9;
    surface.position = [0, 0];
    h.refresh(); h.refresh(); h.refresh();
    assert.equal(h.activities.starts, 0);
    assert.equal(widget.visibility, 0);

    surface.position = [...h.card.position];
    h.refresh();
    assert.equal(h.activities.starts, 0);
    h.refresh(); h.refresh();
    assert.equal(h.activities.starts, 1);
    assert.deepEqual(app.locations, [[144, 52]]);
    h.activities.taskDisplays = [app.display];
    h.refresh();
    assert.equal(widget.visibility, 4);

    h.card.position = [200, 64];
    h.card.height = 520;
    surface.valid = false;
    h.refresh();
    assert.equal(app.alpha, 0);
    assert.equal(widget.visibility, 0);
    surface.position = [...h.card.position];
    surface.valid = true;
    surface.generation++;
    h.refresh(); h.refresh(); h.refresh();
    assert.equal(widget.visibility, 4);
    assert.deepEqual(app.sizes, [[576, 652, 160], [576, 520, 160]]);
    assert.deepEqual(app.locations, [[144, 52], [200, 64]]);
    assert.equal(h.activities.starts, 1);
});

test('Home waits for the display to turn on and retries a refused launch only if no task appears', () => {
    for (const taskAppeared of [false, true]) {
        const h = embeddedNavigator({startErrors: 1});
        const [, widget, app] = h.overlay().children;
        app.display = 9;
        app.displayState = 1;
        h.refresh(); h.refresh(); h.refresh();
        assert.equal(h.activities.starts, 0);

        app.displayState = 2;
        h.refresh(); h.refresh(); h.refresh();
        assert.equal(h.activities.starts, 1);
        assert.equal(widget.visibility, 0);
        h.advance(1_999);
        h.refresh();
        assert.equal(h.activities.starts, 1);

        if (taskAppeared) h.activities.taskDisplays = [app.display];
        h.advance(1);
        h.refresh();
        assert.equal(h.activities.starts, taskAppeared ? 1 : 2);
        h.activities.taskDisplays = [app.display];
        h.refresh();
        assert.equal(widget.visibility, 4);
    }
});

test('Home reapplies the Navigator surface position after wake even when its dimensions stayed the same', () => {
    const h = embeddedNavigator();
    const [, widget, app] = h.overlay().children;
    app.display = 9;
    h.refresh(); h.refresh(); h.refresh();
    h.activities.taskDisplays = [app.display];
    h.refresh();
    assert.equal(app.alpha, 1);

    app.displayState = 1;
    h.refresh();
    assert.equal(app.alpha, 0);
    assert.equal(widget.visibility, 0);
    app.displayState = 2;
    h.refresh(); h.refresh(); h.refresh();
    assert.deepEqual(app.locations, [[144, 52], [144, 52]]);
    assert.equal(h.activities.starts, 1);
    assert.equal(app.alpha, 1);
    assert.equal(widget.visibility, 4);

    // The launcher can miss the OFF state completely while its process is asleep.
    h.sleep(5000);
    h.refresh();
    assert.equal(app.alpha, 0);
    assert.equal(widget.visibility, 0);
    h.refresh(); h.refresh();
    assert.deepEqual(app.locations, [[144, 52], [144, 52], [144, 52]]);
    assert.equal(h.activities.starts, 1);
    assert.equal(app.alpha, 1);
});

test('Home waits for the physical screen after wake even if the embedded display stays on', () => {
    const h = embeddedNavigator();
    const [, widget, app] = h.overlay().children;
    const surface = app.getChildAt(0);
    app.display = 9;
    h.refresh(); h.refresh(); h.refresh();
    h.activities.taskDisplays = [app.display];
    h.refresh();
    assert.equal(app.alpha, 1);

    h.card.screenState = 1;
    h.refresh();
    assert.equal(app.alpha, 0);
    assert.equal(widget.visibility, 0);

    h.card.screenState = 2;
    surface.position = [0, 0];
    h.refresh(); h.refresh(); h.refresh();
    assert.equal(app.alpha, 0);
    assert.equal(widget.visibility, 0);

    surface.position = [...h.card.position];
    h.refresh(); h.refresh(); h.refresh();
    assert.deepEqual(app.locations, [[144, 52], [144, 52]]);
    assert.equal(h.activities.starts, 1);
    assert.equal(app.alpha, 1);
    assert.equal(widget.visibility, 4);
});

test('the traffic widget uses the first real card dimensions and follows a later resize', () => {
    const h = adapterHarness({widgets: TRAFFIC, width: 0, height: 0});
    const refresh = h.timers.find(timer => timer.ms === 1000).fn;
    assert.equal(h.widget.created, 0);
    h.card.width = 500;
    h.card.height = 600;
    refresh();
    assert.deepEqual(h.widget.sizes, [[500, 600, 500, 600]], h.logs.join('\n'));
    h.card.height = 500;
    refresh();
    assert.deepEqual(h.widget.sizes.at(-1), [500, 500, 500, 500]);
    assert.equal(h.widget.created, 1);
});

test('a missing navigator and a temporarily refused widget recover on the existing settings', () => {
    const options = {noNavigator: true, refuseBind: true, widgets: TRAFFIC};
    const h = adapterHarness(options), refresh = h.timers.find(timer => timer.ms === 1000).fn;
    assert.equal(h.overlay(), null);
    options.noNavigator = false;
    h.advance(30_000); refresh();
    const tile = h.overlay();
    assert.equal(tile.children[0].children[1].text, 'Yandex Navigator');
    h.widget.refuse = false;
    h.advance(30_000); refresh();
    assert.equal(h.overlay(), tile);
    assert.equal(tile.children[1].kind, 'widget');
    h.advance(30_000); refresh();
    assert.equal(h.widget.created, 1);
});

test('a failed UI post does not block the next configuration refresh', () => {
    const options = {}, h = adapterHarness(options), refresh = h.timers.find(timer => timer.ms === 1000).fn;
    h.config.value = {schema: 1};
    options.failSchedule = true;
    refresh();
    assert.ok(h.overlay());
    options.failSchedule = false;
    refresh();
    assert.equal(h.overlay(), null);
});

test('a partially attached app window keeps its handle until a failed release can be retried', () => {
    const component = NAVI + '/.NavigatorActivity', views = [];
    const options = {failMount: true, failRelease: true, config: {schema: 1, homeCard: {component}}};
    options.appCard = {
        canLaunch: () => true,
        create(card, target) {
            const view = {embedded: true, getParent() { return this.parent; },
                getTag() { return this.tag; }, setTag(tag) { this.tag = tag; },
                equals(other) { return this === other; }, $dispose() { this.disposed = true; }};
            views.push(view);
            return {target, view};
        },
        release() { if (options.failRelease) throw Error('release unavailable'); }
    };
    const h = adapterHarness(options);
    assert.equal(views.length, 1);
    assert.equal(views[0].disposed, undefined);
    assert.equal(h.result.restoreAll(), false);
    options.failRelease = false;
    assert.equal(h.result.restoreAll(), true);
    assert.equal(views[0].disposed, true);
    assert.equal(h.card.indexOfChild(views[0]), -1);
    options.failMount = false;
    h.advance(30_000);
    h.timers.find(timer => timer.ms === 1000).fn();
    assert.equal(views.length, 2);
});

test('a crashed embedded Navigator is released once and returns after a pause with or without a fallback tile', () => {
    for (const fallback of [null, NAVI]) {
        const component = NAVI + '/.NavigatorActivity';
        const hosts = [];
        let crashed = false;
        const appCard = {
            canLaunch: () => true,
            create(card, target) {
                const view = {getTag() { return this.tag; }, setTag(tag) { this.tag = tag; },
                    equals(other) { return this === other; }, $dispose() {}};
                const host = {view, target};
                hosts.push(host);
                return host;
            },
            update(card, host) { host.failed = crashed; return !crashed; },
            release(view) {
                if (!hosts.some(host => host.view === view)) return;
                assert.equal(view.released, undefined);
                view.released = true;
            }
        };
        const h = adapterHarness({appCard, config: {schema: 1, homeCard: {component, package: fallback}}});
        const refresh = h.timers.find(timer => timer.ms === 1000).fn;
        refresh();
        assert.equal(hosts.length, 1);
        crashed = true;
        refresh();
        assert.equal(hosts[0].view.released, true);
        if (fallback) {
            h.touch(0, 0, 0); h.touch(1, 0, 0);
            assert.equal(h.launched.length, 1);
        }
        crashed = false;
        h.advance(29_999); refresh();
        assert.equal(hosts.length, 1);
        h.advance(1); refresh();
        assert.equal(hosts.length, 2);
        assert.equal(h.result.releaseForLaunch(component), true);
        assert.equal(hosts[1].view.released, true);
    }
});

test('the navigator traffic widget fills the card when the navigator has one', () => {
    const h = adapterHarness({widgets: TRAFFIC});
    const overlay = h.overlay();
    const [column, hosted] = overlay.children;
    assert.equal(column.visibility, 8);
    assert.equal(hosted.kind, 'widget');
    assert.equal(hosted.info.provider.value.name, '2x2');
    assert.deepEqual(h.widget.sizes, [[576, 652, 576, 652]]);
    assert.equal(h.widget.contexts.length, 1);
    assert.equal(h.widget.contexts[0].plain, true);
    assert.equal(h.widget.listening, true);
    assert.deepEqual(h.logs, ['OVC_HOME_CARD_READY']);
    // Its own taps are the widget's; elsewhere the card still opens the navigator.
    h.touch(0, 10, 10);
    h.touch(1, 10, 10);
    assert.equal(h.launched.length, 1);
    // No notification polling while the widget shows.
    let polled = false;
    h.notifications.list = {get length() { polled = true; return 0; }};
    h.timers.find(timer => timer.ms === 2000).fn();
    assert.equal(polled, false);
});

test('turning the setting off releases the widget host', () => {
    const h = adapterHarness({widgets: TRAFFIC});
    h.config.value = {schema: 1};
    h.timers.find(timer => timer.ms === 1000).fn();
    assert.equal(h.overlay(), null);
    assert.equal(h.widget.listening, false);
    assert.equal(h.widget.hostDeleted, 1);
});

test('a widget an earlier agent bound is reused with its settings, others are deleted', () => {
    // A new agent finds one stale widget of another provider and the chosen one.
    const h = adapterHarness({widgets: TRAFFIC, bound: [[3, TRAFFIC[2]], [4, TRAFFIC[1]]]});
    assert.equal(h.overlay().children[1].id, 4);
    assert.deepEqual(h.widget.deleted, [3]);
});

test('the detach handshake keeps the widget bound; only turning the setting off deletes it', () => {
    const h = adapterHarness({widgets: TRAFFIC});
    const id = h.overlay().children[1].id;
    assert.equal(h.result.restoreAll(), true);
    assert.equal(h.overlay(), null);
    assert.equal(h.widget.listening, false);
    assert.equal(h.widget.hostDeleted, 0);
    h.timers.find(timer => timer.ms === 1000).fn();
    assert.equal(h.overlay().children[1].id, id);
    assert.equal(h.widget.listening, true);
});

test('the widget scale follows the setting live, larger meaning larger content, without rebinding', () => {
    // 90 %: laid out a ninth larger, then scaled down, so more map fits and the content is smaller.
    const h = adapterHarness({widgets: TRAFFIC, config: {schema: 1, homeCard: {package: NAVI, scale: 90}}});
    const hosted = h.overlay().children[1];
    assert.deepEqual(hosted.params, {w: 640, h: 724});
    assert.deepEqual(hosted.scale, [0.9, 0.9]);
    assert.deepEqual(hosted.pivot, [0, 0]);
    assert.deepEqual(h.widget.sizes.at(-1), [640, 724, 640, 724]);
    // 150 %: laid out smaller, then scaled up, so the content is larger.
    h.config.value = {schema: 1, homeCard: {package: NAVI, scale: 150}};
    h.timers.find(timer => timer.ms === 1000).fn();
    assert.equal(h.overlay().children[1], hosted);
    assert.equal(h.widget.created, 1);
    assert.deepEqual(hosted.params, {w: 384, h: 435});
    assert.deepEqual(hosted.scale, [1.5, 1.5]);
    assert.deepEqual(h.widget.sizes.at(-1), [384, 435, 384, 435]);
});

test('every size sent to the navigator comes with an update, so it draws for that size', () => {
    // An older 70 % is drawn at 90 %: laid out at the card / 0.9 and scaled down to cover exactly the 576 x 652 card.
    const h = adapterHarness({widgets: TRAFFIC, config: {schema: 1, homeCard: {package: NAVI, scale: 70}}});
    const hosted = h.overlay().children[1];
    assert.deepEqual(hosted.params, {w: 640, h: 724});
    assert.deepEqual(hosted.scale, [0.9, 0.9]);
    assert.equal(Math.round(640 * 0.9), 576);
    assert.equal(Math.round(724 * 0.9), 652);
    assert.deepEqual(h.widget.sizes, [[640, 724, 640, 724]]);
    // The agent runs in its own realm; compare plain JSON.
    const sent = () => JSON.parse(JSON.stringify(h.widget.broadcasts.map(intent => [intent.action, intent.component.name, intent.extras.appWidgetIds])));
    const update = ['android.appwidget.action.APPWIDGET_UPDATE', '2x2', [['java.lang.String', '[I'], {type: 'int', values: [hosted.id]}]];
    assert.deepEqual(sent(), [update]);
    h.config.value = {schema: 1, homeCard: {package: NAVI, scale: 150}};
    h.timers.find(timer => timer.ms === 1000).fn();
    assert.deepEqual(h.widget.sizes.at(-1), [384, 435, 384, 435]);
    assert.deepEqual(sent(), [update, update]);
});

test('the map image covers the card while the navigator redraws, and after each of its updates', () => {
    const h = adapterHarness({widgets: TRAFFIC});
    const hosted = h.overlay().children[1];
    const [map] = h.widget.maps;
    assert.equal(map.scaleType, 'crop');
    // An update from the navigator that inflates its layout anew centres the image again.
    map.scaleType = 'center';
    assert.equal(h.hooks.updateAppWidget.implementation.call(hosted, 'remote'), undefined);
    assert.deepEqual(h.events.at(-1), ['original', 'updateAppWidget']);
    assert.equal(map.scaleType, 'crop');
    // Another host view (none in the factory launcher) is left alone.
    const other = {equals: () => false};
    map.scaleType = 'center';
    h.hooks.updateAppWidget.implementation.call(other, 'remote');
    assert.equal(map.scaleType, 'center');
    assert.deepEqual(h.logs, ['OVC_HOME_CARD_READY']);
});

test('a navigator widget without a map image is laid out and updated all the same', () => {
    const h = adapterHarness({widgets: TRAFFIC, noMapView: true});
    assert.equal(h.widget.maps[0].scaleType, 'center');
    assert.equal(h.widget.broadcasts.length, 1);
    h.hooks.updateAppWidget.implementation.call(h.overlay().children[1], 'remote');
    assert.deepEqual(h.logs, ['OVC_HOME_CARD_READY']);
});

test('the widget scale is 100 % unless the configuration names 50 to 200, and never under 90 %', () => {
    const {widgetScale} = load().api;
    const card = scale => ({schema: 1, homeCard: {package: NAVI, scale}});
    // Below 90 % Android refuses the navigator's picture for its size.
    assert.equal(widgetScale(card(50)), 90);
    assert.equal(widgetScale(card(80)), 90);
    assert.equal(widgetScale(card(90)), 90);
    assert.equal(widgetScale(card(200)), 200);
    for (const scale of [undefined, 49, 201, 90.5, '120', null]) assert.equal(widgetScale(card(scale)), 100, String(scale));
    assert.equal(widgetScale({schema: 1, homeCard: {package: NAVI, scale: 120}, restoreIcons: 'x'}), 100);
    assert.equal(widgetScale(null), 100);
});

test('a refused widget binding falls back to the icon card and is reported', () => {
    const h = adapterHarness({widgets: TRAFFIC, refuseBind: true});
    const [column] = h.overlay().children;
    assert.equal(column.visibility, 0);
    assert.equal(h.overlay().children.length, 1);
    assert.deepEqual(h.logs, ['OVC_HOME_CARD_ERROR stage=widget kind=widget_refused', 'OVC_HOME_CARD_READY']);
});
