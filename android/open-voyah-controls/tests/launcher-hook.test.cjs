const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const source = ['report.js', 'panel-icons.js', 'panel-state.js', 'home-navi-card.js', 'home-weather-card.js', 'home-media-card.js', 'screen-lift.js', 'launcher-buttons.js'].map(file => fs.readFileSync(path.join(__dirname, '../hooks', file), 'utf8')
    .replace(/^import .*;$/gm, '').replaceAll('export function', 'function')).join('\n') + '\ninstall(Java);';

// Launcher resource ids of the keyed tags the OEM click reads.
const OEM_TAG_IDS = {screen_up_item_app_sub_type: 1001, screen_up_item_package: 1002, screen_up_item_icon: 1003};
const OEM_SUBTYPE = OEM_TAG_IDS.screen_up_item_app_sub_type;
// Plain and keyed tags of a mocked view.
const tagged = () => ({
    tags: {}, plainTag: null,
    getTag(key) { return key === undefined ? this.plainTag : this.tags[key] ?? null; },
    setTag(...args) { if (args.length === 1) this.plainTag = args[0]; else this.tags[args[0]] = args[1]; }
});

function harness(config, options = {}) {
    let originalCalls = 0;
    let now = 0;
    const launched = [], logs = [], retries = [], timers = [];
    let inClick = false, inTheme = false, iconReads = 0, decodes = 0;
    const originalViews = [];
    const click = { call(nav, view) {
        if (!inClick) return dispatchClick(nav, view);
        originalCalls++;
        originalViews.push(view);
        // Like NavigationBar.onClick on the car: an added button with an item id but no subtype tag crashed the
        // launcher in AppLauncher.startAppBySubType.
        const name = view?.added ? view.getResources().getResourceEntryName(view.getId()) : '';
        if (/^screen_up_icon_[1-4]$/.test(name ?? '') && view.getTag(OEM_SUBTYPE) == null) {
            throw new Error("java.lang.NullPointerException: Attempt to invoke virtual method 'int java.lang.String.hashCode()'");
        }
        if (options.failNative) throw new Error('java.lang.IllegalStateException: private native action');
        return 'oem';
    }};
    function dispatchClick(nav, view) {
        inClick = true;
        try { return click.implementation.call(nav, view); }
        finally { inClick = false; }
    }
    let originalHolds = 0;
    const holds = [0,1].map(() => ({call() { originalHolds++; return false; }}));
    const init = { call(nav) {
        if (nav.replacement) {
            const [field, resource] = nav.replacement;
            nav.views[resource] = nav[field].value = makeView(nav, resource);
            nav.replacement = null;
        }
    } };
    // The OEM constructor inflates the lowered menu after the normal panel.
    const initDown = { call(nav) {
        if (nav.lateLowered) { makeLowered(nav); nav.lateLowered = false; }
    } };
    const theme = { call(nav) {
        if (!inTheme) return dispatchTheme(nav);
        for (const view of Object.values(nav.views ?? {})) view.background = view.stock;
    }};
    function dispatchTheme(nav) {
        inTheme = true;
        try { return theme.implementation.call(nav); }
        finally { inTheme = false; }
    }
    const release = { call() {} };
    // The launcher's screen-lift switch and the Settings.Global values the agent writes.
    const lift = { call(nav, type) { nav.liftType = type; } };
    const written = [];
    const selection = { call(nav) {
        nav.stockUpdates++;
        nav.checked = nav.stockChecked ?? -1;
        nav.downChecked = nav.stockDownChecked ?? -1;
    }};
    const manager = {
        resolveActivity(intent) {
            if (options.missing && options.missing === intent.component) return null;
            const packageName = intent.component?.split('/')[0] ?? 'com.android.settings';
            return {
                activityInfo: {value:{packageName:{value:packageName}}},
                loadLabel: () => 'label ' + (intent.component ?? intent.action),
                loadIcon() {
                    return {component:intent.component ?? intent.action, getIntrinsicWidth:() => 128, getIntrinsicHeight:() => 64};
                }
            };
        },
        // Apps name a panel glyph only through options.glyphs: {package: drawable id}.
        getApplicationInfo: {overload(...types) {
            assert.deepEqual(types, ['java.lang.String', 'int']);
            return {call(self, packageName, flags) {
                assert.equal(self, manager);
                assert.equal(flags, 0x80);
                if (options.failGlyph) throw new Error('android.content.pm.PackageManager$NameNotFoundException');
                const id = options.glyphs?.[packageName];
                const metaData = id === undefined ? null
                    : {getInt: key => key === 'org.openvoyah.controls.PANEL_ICON' ? id : 0};
                return {packageName, metaData: {value: metaData}};
            }};
        }},
        getDrawable(packageName, id, app) {
            assert.equal(app.packageName, packageName);
            if (options.missingGlyph) return null;
            const [width, height] = options.glyphSize ?? [234, 201];
            return {glyph:id, packageName, getIntrinsicWidth:() => width, getIntrinsicHeight:() => height};
        }
    };
    const context = {
        getPackageName: () => 'com.qinggan.app.launcher',
        getContentResolver() { return {}; },
        getPackageManager() { return manager; },
        startActivity: { overload() { return { call(self, intent, extras) {
            if (options.failLaunch) throw new Error('Activity not found');
            launched.push({ intent, display: extras.display });
        } }; } }
    };
    const object = value => Object.assign(value, { equals(other) { return other === this; }, $dispose() {} });
    function makeView(nav, resource) {
        const view = object({
            ...tagged(),
            stock: object({resource}), draws: 0, holdEnabled: options.stockHolds?.includes(resource) ?? false,
            getId: () => 10 + Object.keys(nav.views).indexOf(resource),
            getResources: () => ({getResourceEntryName: () => resource, getIdentifier: name => OEM_TAG_IDS[name] ?? 0}),
            getContext: () => context,
            getLayoutParams: () => ({width: {value:116}, height: {value:90}}), getWidth: () => 0, getHeight: () => 0,
            getPaddingLeft: () => 4, getPaddingTop: () => 5, getPaddingRight: () => 6, getPaddingBottom: () => 7,
            setPadding(...insets) { this.insets = insets; },
            setBackground(background) { this.background = background; this.draws++; },
            getBackground() { return this.background; },
            setLongClickable(value) {
                if (!value && options.failRestore) return;
                this.holdEnabled = value;
            },
            isLongClickable() { return this.holdEnabled; },
            getParent() { return this.parent ?? null; },
            mListenerInfo: {value: {mOnClickListener: {value: nav}}}
        });
        view.background = view.stock;
        if (resource.startsWith('screen_up_icon_')) {
            view.tags[OEM_SUBTYPE] = 'subtype:' + resource;
            view.tags[OEM_TAG_IDS.screen_up_item_package] = 'package:' + resource;
        }
        if (resource === 'screen_up_all_app_icon') view.tags[OEM_SUBTYPE] = 'ALL_APPS';
        return view;
    }
    // A lowered-menu button the agent creates: it takes its id, size, listener and picture from the agent.
    function makeButton(context) {
        return object({
            ...tagged(),
            added: true, id: -1, params: null, background: null, holdEnabled: false, parent: null, description: null,
            mListenerInfo: {value: {mOnClickListener: {value: null}}},
            setId(id) { this.id = id; }, getId() { return this.id; },
            setLayoutParams(params) { this.params = params; }, getLayoutParams() { return this.params; },
            getWidth: () => 0, getHeight: () => 0, getContext: () => context,
            getResources() {
                const nav = this.mListenerInfo.value.mOnClickListener.value;
                const name = Object.keys(nav.views).find(key => nav.views[key].getId() === this.id);
                return {getResourceEntryName: () => name};
            },
            getPaddingLeft: () => 0, getPaddingTop: () => 0, getPaddingRight: () => 0, getPaddingBottom: () => 0,
            setBackground(background) {
                if (options.failAddedIcon) throw new Error('java.lang.IllegalStateException: private drawable');
                this.background = background;
            },
            getBackground() { return this.background; },
            setContentDescription(text) { this.description = text; },
            setOnClickListener(listener) { this.mListenerInfo.value.mOnClickListener.value = listener; },
            setLongClickable(value) { this.holdEnabled = value; }, isLongClickable() { return this.holdEnabled; },
            getParent() { return this.parent; }
        });
    }
    // The H97 lowered-screen menu: a 560 px frame whose radio group holds Home and a hidden, unwired Phone.
    function makeLowered(nav) {
        const home = makeView(nav, 'screen_down_home_icon');
        const phone = object({phone: true, getTag: () => null});
        nav.views.screen_down_home_icon = home;
        nav.mScreenDownHomeView = {value: home};
        nav.downChecked = -1;
        const group = object({
            children: [home, phone], layouts: 0,
            params: {topMargin: {value: 142}, bottomMargin: {value: 142}},
            getCheckedRadioButtonId: () => nav.downChecked,
            check(id) { nav.downChecked = id; },
            clearCheck() { nav.downChecked = -1; },
            indexOfChild(view) { return this.children.indexOf(view); },
            getChildCount() { return this.children.length; },
            getChildAt(index) { return this.children[index] ?? null; },
            addView: {overload(...types) {
                assert.deepEqual(types, ['android.view.View', 'int', 'android.view.ViewGroup$LayoutParams']);
                return {call(self, view, index, params) {
                    assert.equal(params, view.params);
                    if (options.failAddView) throw new Error('java.lang.IllegalStateException: private parent');
                    assert.ok(!self.children.includes(view), 'a button is added once');
                    self.children.splice(index, 0, view); view.parent = self;
                }};
            }},
            removeView(view) {
                if (options.failRemoveView) return;
                this.children.splice(this.children.indexOf(view), 1); view.parent = null;
            },
            getLayoutParams() { return this.params; },
            setLayoutParams(params) { this.params = params; this.layouts++; },
            getPaddingTop: () => 16, getPaddingBottom: () => 16
        });
        home.parent = group;
        nav.mScreenDownRadioGroup = {value: group};
        nav.mScreenDownView = {value: {getLayoutParams: () => ({height: {value: options.frameHeight ?? 560}})}};
    }
    function makeBar(screen) {
        const nav = {isNav:true, mScreenId:{value:screen}, mContext:{value:context}, views:{}, equals(other) { return other === this; }};
        nav.stockUpdates = 0;
        nav.mScreenUpRadioGroup = {value: {
            getCheckedRadioButtonId: () => nav.checked,
            check: id => { nav.checked = id; }
        }};
        for (const [field, resource] of [
            ['mScreenUpHomeView', 'screen_up_home_icon'],
            ['mScreenUpAllAppView', 'screen_up_all_app_icon'],
            ['mScreenUpItemView1', 'screen_up_icon_1'],
            ['mScreenUpItemView2', 'screen_up_icon_2'],
            ['mScreenUpItemView3', 'screen_up_icon_3'],
            ['mScreenUpItemView4', 'screen_up_icon_4']
        ]) {
            if (options.missingFields?.includes(field)) continue;
            const view = makeView(nav, resource);
            nav[field] = {value:view};
            nav.views[resource] = view;
        }
        if (options.lateLowered) nav.lateLowered = true;
        else if (!options.noLowered) makeLowered(nav);
        return nav;
    }
    const existing = (options.existing ?? []).map(makeBar);
    const classes = {
        'com.qinggan.mainlauncher.navigation.NavigationBar': {
            class: { isInstance(value) { return value.isNav === true; } }, onClick: {overload:() => click},
            initScreenUpViews: {overload:() => init},
            initScreenDownViews: options.noLowered ? undefined : {overload:() => initDown}, updateTheme: options.noTheme ? undefined : {overload:() => theme},
            release: {overload:() => release},
            doScreenLift: options.noLift ? undefined : {overload(...types) { assert.deepEqual(types, ['int']); return lift; }},
            updateSelectedApp: options.noSelection ? undefined : {overload:() => selection}
        },
        'android.view.View': { performLongClick: { overload(...coordinates) { return holds[coordinates.length ? 1 : 0]; } } },
        'android.widget.RadioGroup': {},
        'com.qinggan.launcher.base.widget.NoToggleRadioButton': {$new: {overload(...types) {
            assert.deepEqual(types, ['android.content.Context', 'android.util.AttributeSet', 'int']);
            return {call(self, context, attributes, style) {
                assert.equal(attributes, null);
                assert.equal(style, 0);
                return makeButton(context);
            }};
        }}},
        'android.widget.RadioGroup$LayoutParams': {$new: {overload(...types) {
            assert.deepEqual(types, ['int', 'int']);
            return {call(self, width, height) {
                return {width: {value: width}, height: {value: height}, topMargin: {value: 0}, bottomMargin: {value: 0}};
            }};
        }}},
        'android.view.ViewGroup$MarginLayoutParams': {},
        'android.view.View$OnClickListener': {},
        'java.lang.String': {$new: text => String(text)},
        'com.qinggan.utils.ScreenLiftUtils': {getScreenLiftState() {
            if (options.failLiftState) throw new Error('java.lang.RuntimeException: private property');
            return options.liftState ?? 2;
        }},
        'android.provider.Settings$Global': { putString(resolver, key, value) {
            if (options.failPut) return false;
            written.push([key, value]); return true;
        }, getString(resolver, key) {
            if (key === 'org.openvoyah.controls.panelIcons') {
                iconReads++;
                return options.panelIcons === undefined ? null : JSON.stringify(options.panelIcons);
            }
            assert.equal(key, 'org.openvoyah.controls.panel'); return typeof config === 'string' ? config : JSON.stringify(config);
        } },
        'android.util.Base64': {decode(data, flags) { assert.equal(flags, 0); return Array.from(data, c => c.charCodeAt(0)); }},
        'android.graphics.BitmapFactory': {decodeByteArray(bytes, offset, length) {
            decodes++;
            const text = String.fromCharCode(...bytes.slice(offset, offset + length));
            return text === 'broken' ? null : {png: text, $dispose() {}};
        }},
        'android.graphics.drawable.BitmapDrawable': {$new(resources, bitmap) {
            const [width, height] = options.publishedSize ?? [112, 112];
            return {bitmap, getIntrinsicWidth: () => width, getIntrinsicHeight: () => height};
        }},
        'android.content.Intent': { $new(action) { return {
            action, addCategory(c) { this.category = c; }, setComponent(c) { this.component = c; }, addFlags(f) { this.flags = (this.flags ?? 0) | f; },
            putExtra: { overload() { return { call(intent, key, value) { intent.extras = {[key]:value}; } }; } }
        }; } },
        'android.content.ComponentName': { unflattenFromString(s) { return s; }, $new(pkg, cls) { return pkg + '/' + cls; } },
        'android.app.ActivityOptions': { makeBasic() { return { setLaunchDisplayId(id) { this.display = id; }, toBundle() { return { display: this.display }; } }; } },
        'android.app.ActivityThread': {currentApplication:() => context},
        'android.content.pm.PackageManager': {MATCH_DEFAULT_ONLY:{value:65536}},
        'android.graphics.drawable.LayerDrawable': {$new(layers) { return {
            layers, icon: layers[0],
            setLayerGravity(index, gravity) { this.gravity = [index, gravity]; },
            setLayerSize(index, width, height) { this.sizedLayer = index; this.size = [width,height]; },
            setColorFilter(filter) { this.filter = filter; }
        }; }},
        'android.graphics.ColorMatrixColorFilter': {$new(matrix) { return {matrix}; }},
        'android.graphics.drawable.RippleDrawable': {$new(color, layer, mask) { return object({color, layer, mask}); }},
        'android.graphics.drawable.GradientDrawable': {$new() { return {setColor(color) { this.color = color; }, setCornerRadius(radius) { this.radius = radius; }}; }},
        'android.content.res.ColorStateList': {valueOf:color => color},
        'android.view.Gravity': {CENTER:{value:17}},
        'java.lang.ref.WeakReference': {$new(referent) { return {get: () => referent, $dispose() {}}; }},
        'android.util.Log': { i(tag, line) { logs.push(line); }, w(tag, line) { logs.push(line); } }
    };
    vm.runInNewContext(source, {
        Java: {
            array(name, values) { return values; }, retain(x) { return x; }, cast(x) { return x; },
            choose(name, callbacks) {
                if (options.failChoose) throw new Error('java.lang.IllegalStateException: private heap scan');
                existing.forEach(nav => callbacks.onMatch(Object.assign(nav, {$dispose(){}}))); callbacks.onComplete();
            },
            scheduleOnMainThread(fn) { fn(); }, perform(fn) { fn(); },
            use(name) {
                if (options.noNav && name.endsWith('NavigationBar')) throw Error('class not loaded');
                if (options.noButtonClass && name.endsWith('NoToggleRadioButton')) throw Error('java.lang.ClassNotFoundException: ' + name);
                // A launcher without the factory navigation card: the home card reports it and stays off.
                if (name.startsWith('com.qinggan.app.launcher.homecard.')) throw Error('java.lang.ClassNotFoundException: ' + name);
                // Nor its media framework: the media card reports it and stays off.
                if (name.startsWith('com.qinggan.media.helper.')) throw Error('java.lang.ClassNotFoundException: ' + name);
                assert.ok(classes[name], name); return classes[name];
            }
        },
        Process: { id: 42 }, console: { log(line) { logs.push(line); } }, Date: {now: () => now},
        setTimeout(fn,ms) { retries.push({fn,ms}); }, setInterval(fn) { timers.push(fn); return fn; },
        clearInterval(fn) {
            if (options.failDispose) throw new Error('java.lang.IllegalStateException: private timer');
            timers.splice(timers.indexOf(fn),1);
        }
    });
    function bar(screen) {
        const nav = makeBar(screen);
        init.implementation.call(nav);
        return nav;
    }
    function performHold(view, coordinates) {
        return holds[coordinates.length ? 1 : 0].implementation.call(view, ...coordinates);
    }
    return {
        retries, logs, existing, get iconReads() { return iconReads; }, get decodes() { return decodes; },
        hooks: {click, init, initDown, selection, holds, theme, release, lift},
        written,
        lift(nav, type) { lift.implementation.call(nav, type); },
        initDown(nav) { initDown.implementation.call(nav); },
        holdView(view, ...coordinates) { return performHold(view, coordinates); },
        bar,
        setConfig(value) { config = value; },
        tick(ms = 1000) { now += ms; timers.forEach(fn => fn()); },
        theme(nav) { dispatchTheme(nav); },
        select(nav, pkg, activity) { selection.implementation.call(nav, pkg, activity); },
        release(nav) { release.implementation.call(nav); },
        replace(nav, field, resource) {
            nav.replacement = [field, resource];
            init.implementation.call(nav);
        },
        tap(nav, name) { return dispatchClick(nav, nav.views[name]); },
        // The OEM NavigationBar.onClick itself, as it runs once no agent hook is left.
        oem(nav, view) { inClick = true; try { return click.call(nav, view); } finally { inClick = false; } },
        lowered(nav) { return nav.mScreenDownRadioGroup.value; },
        added(nav) { return nav.mScreenDownRadioGroup.value.children.filter(view => view.added); },
        tapView(nav, view) { return dispatchClick(nav, view); },
        holdAndRelease(nav, name, ...coordinates) {
            const view = nav.views[name];
            if (!view.isLongClickable() || !performHold(view, coordinates)) dispatchClick(nav, view);
        },
        hold(screen, resource, isNav = true, ...coordinates) {
            const nav = bar(screen);
            const view = nav.views[resource] ?? makeView(nav, resource);
            if (!isNav) view.mListenerInfo.value.mOnClickListener.value = {isNav: false};
            return performHold(view, coordinates);
        },
        click(screen, resource) { const nav = bar(screen); return dispatchClick(nav, nav.views[resource] ?? makeView(nav, resource)); },
        launched, logs, originalViews, get originalCalls() { return originalCalls; }, get originalHolds() { return originalHolds; }
    };
}
test('missing NavigationBar schedules recovery and installs when class becomes available', () => {
    const options={noNav:true};const h=harness({schema:1,enabled:false,actions:{}},options);
    assert.equal(h.retries.length,1);assert.equal(h.retries[0].ms,30000);
    assert.ok(h.logs.some(s=>s.includes('OVC_PANEL_ERROR')));
    options.noNav=false;h.retries[0].fn();
    h.click(0,'screen_up_icon_1');assert.equal(h.originalCalls,1);
});
const action = { kind: 'LAUNCH_APP', component: 'com.example.player/.Main' };
const config = actions => ({ schema: 1, enabled: true, actions });

test('voice shortcuts target the real QuickVoiceActivity directly on their own display', () => {
    const component = 'org.openvoyah.controls/org.openvoyah.controls.QuickVoiceActivity';
    for (const [screen, slot, resource] of [[0, 'navbar01', 'screen_up_icon_1'], [1, 'navbar11', 'screen_up_home_icon']]) {
        const h = harness(config({ [slot]: { kind: 'START_VOICE' } }));
        const bar = h.bar(screen);
        assert.equal(bar.views[resource].background.layer.icon.component, component);
        h.tap(bar, resource);
        assert.equal(h.originalCalls, 0);
        assert.equal(h.launched.length, 1);
        const launch = h.launched[0];
        assert.equal(launch.display, screen);
        assert.equal(launch.intent.component, component);
        assert.equal(launch.intent.flags, 0x20000000 | 0x10000000 | 0x00200000 | 0x00010000);
        assert.equal(launch.intent.action, undefined);
        assert.equal(launch.intent.category, undefined);
        assert.equal(launch.intent.extras, undefined);
    }
});

test('unavailable or refused direct voice launches retain one native fallback', () => {
    const component = 'org.openvoyah.controls/org.openvoyah.controls.QuickVoiceActivity';
    for (const options of [{missing:component}, {failLaunch:true}]) {
        const h = harness(config({navbar01:{kind:'START_VOICE'}, navbar02:action}), options);
        const bar = h.bar(0), voice = bar.views.screen_up_icon_1;
        assert.equal(h.tap(bar, 'screen_up_icon_1'), 'oem');
        assert.equal(h.originalCalls, 1);
        assert.equal(h.launched.length, 0);
        assert.equal(voice.background === voice.stock, Boolean(options.missing));
        const wasMissing = Boolean(options.missing);
        options.missing = null;
        options.failLaunch = false;
        if (wasMissing) h.tick(30_000);
        h.tap(bar, 'screen_up_icon_1');
        assert.equal(h.launched.at(-1).intent.component, component);
        h.tap(bar, 'screen_up_icon_2');
        assert.equal(h.launched.at(-1).intent.component, action.component);
        assert.equal(h.originalCalls, 1);
    }
});

test('navigation launches chosen activity on central display and suppresses OEM handler', () => {
    const h = harness(config({ navbar01: action })); h.click(0, 'screen_up_icon_1');
    assert.equal(h.originalCalls, 0); assert.equal(h.launched.length, 1); assert.equal(h.launched[0].display, 0);
    assert.equal(h.launched[0].intent.component, action.component);
});
test('music has an independent mapping', () => {
    const h = harness(config({ navbar02: action })); h.click(0, 'screen_up_icon_1'); h.click(0, 'screen_up_icon_2');
    assert.equal(h.originalCalls, 1); assert.equal(h.launched.length, 1);
});

test('explicit center Home and All apps assignments use their own fields and display', () => {
    const home = {kind:'LAUNCH_APP', component:'org.example.home/.Main'};
    const apps = {kind:'LAUNCH_APP', component:'org.example.apps/.Main'};
    const h = harness(config({mainHome:home, mainApps:apps, navbar11:action}));
    const center = h.bar(0), passenger = h.bar(1);
    for (const [resource, assigned] of [['screen_up_home_icon', home], ['screen_up_all_app_icon', apps]]) {
        const view = center.views[resource];
        assert.equal(view.background.layer.icon.component, assigned.component);
        assert.equal(view.isLongClickable(), true);
        h.tap(center, resource);
        assert.equal(h.launched.at(-1).intent.component, assigned.component);
        assert.equal(h.launched.at(-1).display, 0);
    }
    h.tap(passenger, 'screen_up_home_icon');
    assert.equal(h.launched.at(-1).intent.component, action.component);
    assert.equal(h.launched.at(-1).display, 1);
    assert.equal(h.tap(passenger, 'screen_up_all_app_icon'), 'oem');
    assert.equal(h.originalCalls, 1);
    assert.equal(h.launched.length, 3);
});

test('Controls app menu uses the explicit apps entry point, task flags, display and activity icon', () => {
    const apps = {kind:'CONTROLS_APPS'};
    const h = harness(config({mainApps:apps, navbar15:apps}));
    const component = 'org.openvoyah.controls/org.openvoyah.controls.MainActivity';
    for (const [screen, resource] of [[0, 'screen_up_all_app_icon'], [1, 'screen_up_icon_4']]) {
        const bar = h.bar(screen), view = bar.views[resource];
        assert.equal(view.background.layer.icon.component, component);
        h.tap(bar, resource);
        const launch = h.launched.at(-1);
        assert.equal(launch.intent.action, 'org.openvoyah.controls.action.OPEN_APPS');
        assert.equal(launch.intent.component, component);
        assert.equal(launch.intent.flags, 0x04000000 | 0x20000000 | 0x10000000 | 0x00200000);
        assert.equal(launch.intent.category, undefined);
        assert.equal(launch.intent.extras, undefined);
        assert.equal(launch.display, screen);
    }
    assert.equal(h.originalCalls, 0);
    assert.equal(h.click(0, 'screen_up_home_icon'), 'oem');
    assert.equal(h.click(1, 'screen_up_all_app_icon'), 'oem');
    assert.equal(h.originalCalls, 2);
});

test('Controls app-menu hold invokes native once and consumes release for both hold signatures', () => {
    for (const coordinates of [[], [18, 24]]) {
        const h = harness(config({mainApps:{kind:'CONTROLS_APPS'}}));
        h.holdAndRelease(h.bar(0), 'screen_up_all_app_icon', ...coordinates);
        assert.equal(h.originalCalls, 1);
        assert.equal(h.originalHolds, 0);
        assert.equal(h.launched.length, 0);
    }
});

test('clearing or disabling the Controls app menu restores the native icon, hold and tap', () => {
    for (const next of [config({mainApps:{kind:'NONE'}}), config({}), {schema:1, enabled:false, actions:{mainApps:{kind:'CONTROLS_APPS'}}}]) {
        const h = harness(config({mainApps:{kind:'CONTROLS_APPS'}})), bar = h.bar(0);
        const view = bar.views.screen_up_all_app_icon;
        assert.notEqual(view.background, view.stock);
        h.setConfig(next); h.tick();
        assert.equal(view.background, view.stock);
        assert.equal(view.isLongClickable(), false);
        assert.equal(h.tap(bar, 'screen_up_all_app_icon'), 'oem');
        assert.equal(h.originalCalls, 1);
        assert.equal(h.launched.length, 0);
    }
});

test('the bottom Controls button opens the app grid again after a missing activity or failed launch', () => {
    for (const options of [{missing:'org.openvoyah.controls/org.openvoyah.controls.MainActivity'}, {failLaunch:true}]) {
        const h = harness(config({mainApps:{kind:'CONTROLS_APPS'}, navbar02:action}), options);
        const bar = h.bar(0), view = bar.views.screen_up_all_app_icon;
        h.tick();
        const menu = h.added(bar).find(button => button.getId() === view.getId());
        assert.equal(h.tap(bar, 'screen_up_all_app_icon'), 'oem');
        assert.equal(h.originalCalls, 1);
        assert.equal(h.launched.length, 0);
        assert.equal(view.background === view.stock, Boolean(options.missing));
        assert.equal(view.isLongClickable(), !options.missing);
        options.failLaunch = false; options.missing = null;
        if (!menu) h.tick(30_000);
        const recovered = h.added(bar).filter(button => button.getId() === view.getId());
        assert.equal(recovered.length, 1);
        if (menu) assert.equal(recovered[0], menu);
        h.tapView(bar, recovered[0]);
        h.tap(bar, 'screen_up_all_app_icon');
        assert.deepEqual(h.launched.map(item => item.intent.action), Array(2).fill('org.openvoyah.controls.action.OPEN_APPS'));
        assert.equal(h.originalCalls, 1);
        h.tap(bar, 'screen_up_icon_2');
        assert.equal(h.launched.at(-1).intent.component, action.component);
    }
});

test('assigned center Home and All apps holds invoke the native click once and consume release', () => {
    for (const [slot, resource] of [['mainHome', 'screen_up_home_icon'], ['mainApps', 'screen_up_all_app_icon']]) {
        for (const coordinates of [[], [18, 24]]) {
            const h = harness(config({[slot]:action}));
            h.holdAndRelease(h.bar(0), resource, ...coordinates);
            assert.equal(h.originalCalls, 1);
            assert.equal(h.originalHolds, 0);
            assert.equal(h.launched.length, 0);
        }
    }
});

test('cleared and disabled center assignments restore the native icon, hold flag and click', () => {
    for (const [slot, resource] of [['mainHome', 'screen_up_home_icon'], ['mainApps', 'screen_up_all_app_icon']]) {
        for (const next of [config({}), {schema:1, enabled:false, actions:{[slot]:action}}]) {
            const h = harness(config({[slot]:action})), bar = h.bar(0), view = bar.views[resource];
            assert.notEqual(view.background, view.stock);
            h.setConfig(next); h.tick();
            assert.equal(view.background, view.stock);
            assert.equal(view.isLongClickable(), false);
            assert.equal(h.tap(bar, resource), 'oem');
            assert.equal(h.originalCalls, 1);
            assert.equal(h.launched.length, 0);
        }
    }
});

test('unavailable and failed center assignments preserve native behavior without losing music', () => {
    const music = {kind:'LAUNCH_APP', component:'org.example.music/.Main'};
    for (const [slot, resource] of [['mainHome', 'screen_up_home_icon'], ['mainApps', 'screen_up_all_app_icon']]) {
        for (const options of [{missing:action.component}, {failLaunch:true}]) {
            const h = harness(config({[slot]:action, navbar02:music}), options);
            const bar = h.bar(0), view = bar.views[resource];
            assert.equal(h.tap(bar, resource), 'oem');
            assert.equal(h.originalCalls, 1);
            assert.equal(h.launched.length, 0);
            assert.equal(view.background === view.stock, Boolean(options.missing));
            assert.equal(view.isLongClickable(), !options.missing);
            const wasMissing = Boolean(options.missing);
            options.failLaunch = false;
            options.missing = null;
            if (wasMissing) h.tick(30_000);
            h.tap(bar, resource);
            assert.equal(h.launched.at(-1).intent.component, action.component);
            h.tap(bar, 'screen_up_icon_2');
            assert.equal(h.launched.at(-1).intent.component, music.component);
        }
    }
});

test('missing optional fields keep center navigation, music and their foreground selection usable', () => {
    for (const missingFields of [['mScreenUpHomeView'], ['mScreenUpAllAppView'], ['mScreenUpHomeView', 'mScreenUpAllAppView']]) {
        const h = harness(config({navbar01:action, navbar02:action, mainHome:action, mainApps:action}), {missingFields});
        const bar = h.bar(0);
        for (const resource of ['screen_up_icon_1', 'screen_up_icon_2']) {
            h.tap(bar, resource);
            assert.equal(h.launched.at(-1).display, 0);
            assert.equal(h.launched.at(-1).intent.component, action.component);
        }
        h.select(bar, 'com.example.player', '.Main');
        assert.equal(bar.checked, bar.views.screen_up_icon_1.getId());
        for (const [field, resource] of [['mScreenUpHomeView', 'screen_up_home_icon'], ['mScreenUpAllAppView', 'screen_up_all_app_icon']]) {
            if (!missingFields.includes(field)) {
                h.tap(bar, resource);
                assert.equal(h.launched.at(-1).intent.component, action.component);
            }
        }
        assert.equal(h.originalCalls, 0);
        assert.ok(h.logs.some(line => line.startsWith('OVC_READY NavigationBar')));
    }
});

test('center Home and All apps require both the observed resource and owned view field', () => {
    for (const [slot, resource] of [['mainHome', 'screen_up_home_icon'], ['mainApps', 'screen_up_all_app_icon']]) {
        const h = harness(config({[slot]:action})), bar = h.bar(0), owned = bar.views[resource];
        const impostor = {...owned};
        assert.equal(h.tapView(bar, impostor), 'oem');
        owned.getResources = () => ({getResourceEntryName: () => 'screen_up_icon_3'});
        assert.equal(h.tap(bar, resource), 'oem');
        assert.equal(h.originalCalls, 2);
        assert.equal(h.launched.length, 0);
    }
});
test('five passenger positions route to display one', () => {
    const views = ['screen_up_home_icon', 'screen_up_icon_1', 'screen_up_icon_2', 'screen_up_icon_3', 'screen_up_icon_4'];
    views.forEach((view, i) => {
        const h = harness(config({ ['navbar1' + (i + 1)]: action })); h.click(1, view);
        assert.equal(h.originalCalls, 0); assert.equal(h.launched[0].display, 1);
    });
});
test('home, climate, all-apps and other displays preserve OEM actions', () => {
    const h = harness(config({ navbar01: action, navbar11: action }));
    for (const [display, view] of [[0, 'screen_up_home_icon'], [0, 'screen_up_temperature_content'], [1, 'screen_up_all_app_icon'], [2, 'screen_up_icon_1']]) h.click(display, view);
    assert.equal(h.originalCalls, 4); assert.equal(h.launched.length, 0);
});
test('disabled and unconfigured hooks call original exactly once', () => {
    for (const value of [null, { schema: 1, enabled: false, actions: { navbar01: action } }, config({})]) {
        const h = harness(value); h.click(0, 'screen_up_icon_1'); assert.equal(h.originalCalls, 1);
    }
});
test('bad config and unsupported schema fail open', () => {
    for (const value of ['invalid JSON', { schema: 2, enabled: true, actions: { navbar01: action } }]) {
        const h = harness(value); h.click(0, 'screen_up_icon_1'); assert.equal(h.originalCalls, 1);
    }
});
test('failed activity launch falls back without double invocation', () => {
    const h = harness(config({ navbar01: action }), { failLaunch: true }); h.click(0, 'screen_up_icon_1'); assert.equal(h.originalCalls, 1); assert.equal(h.launched.length, 0);
});
test('arbitrary intent strings and unknown actions are rejected', () => {
    for (const a of [{ kind: 'LAUNCH_APP', component: 'intent://unsafe' }, { kind: 'SHELL', component: 'anything' }, { kind: 'NONE' }]) {
        const h = harness(config({ navbar01: a })); h.click(0, 'screen_up_icon_1'); assert.equal(h.originalCalls, 1);
    }
});
test('settings actions run on the requested display', () => {
    for (const kind of ['SYSTEM_SETTINGS', 'CONTROLS_SETTINGS']) {
        const h = harness(config({ navbar11: { kind } })); h.click(1, 'screen_up_home_icon'); assert.equal(h.originalCalls, 0); assert.equal(h.launched[0].display, 1);
    }
    const h = harness(config({navbar01: {kind: 'CONTROLS_SETTINGS'}}));
    h.click(0, 'screen_up_icon_1');
    assert.equal(h.launched[0].intent.action, 'org.openvoyah.controls.action.OPEN_SETTINGS');
    assert.equal(h.launched[0].intent.component, 'org.openvoyah.controls/org.openvoyah.controls.MainActivity');
    assert.equal(h.launched[0].intent.flags & (0x04000000 | 0x20000000), 0x04000000 | 0x20000000);
});

test('long press runs OEM click once, consumes release, and never launches replacement', () => {
    for (const coordinates of [[], [18,24]]) {
        const h = harness(config({navbar01: action}));
        assert.equal(h.hold(0, 'screen_up_icon_1', true, ...coordinates), true);
        assert.equal(h.originalCalls, 1); assert.equal(h.originalHolds, 0); assert.equal(h.launched.length, 0);
        h.holdAndRelease(h.bar(0), 'screen_up_icon_1', ...coordinates);
        assert.equal(h.originalCalls, 2); assert.equal(h.launched.length, 0);
    }
});
test('long press preserves OEM long handler for disabled, invalid and unmapped buttons', () => {
    for (const value of [null, config({}), { schema: 1, enabled: false, actions: { navbar01: action } }, 'bad json', config({ navbar01: { kind: 'NONE' } })]) {
        const h = harness(value); assert.equal(h.hold(0, 'screen_up_icon_1'), false);
        assert.equal(h.originalHolds, 1); assert.equal(h.originalCalls, 0);
    }
});
test('long press does not capture other listeners or climate and home', () => {
    const h = harness(config({ navbar01: action }));
    h.hold(0, 'screen_up_icon_1', false); h.hold(0, 'screen_up_home_icon'); h.hold(0, 'screen_up_temperature_content');
    assert.equal(h.originalHolds, 3); assert.equal(h.originalCalls, 0);
});
test('new launcher bars enable holds only on assigned supported display positions', () => {
    const h = harness(config({navbar01: action, navbar15: action}));
    const enabled = screen => {
        const {views} = h.bar(screen);
        return Object.keys(views).filter(name => views[name].isLongClickable());
    };
    assert.deepEqual(enabled(0), ['screen_up_icon_1']);
    assert.deepEqual(enabled(1), ['screen_up_icon_4']);
    assert.deepEqual(enabled(2), []);
});

test('existing navigation, music and passenger radio buttons use the same component for their icon and tap', () => {
    const navigation = {kind:'LAUNCH_APP', component:'test.navigation/.Maps'};
    const radio = {kind:'LAUNCH_APP', component:'test.radio/.Listen'};
    const h = harness(config({navbar01:navigation, navbar02:action, navbar14:radio}), {existing:[0,1]});
    const [center, passenger] = h.existing;
    for (const [bar, name, app, display] of [
        [center, 'screen_up_icon_1', navigation, 0],
        [center, 'screen_up_icon_2', action, 0],
        [passenger, 'screen_up_icon_3', radio, 1]
    ]) {
        const view = bar.views[name];
        assert.equal(view.background.layer.icon.component, app.component);
        assert.deepEqual(view.background.layer.size, [56,28]);
        assert.deepEqual(view.background.layer.gravity, [0, 17]);
        assert.equal(view.background.layer.sizedLayer, 0);
        assert.equal(view.background.mask, null);
        assert.deepEqual(view.insets, [4,5,6,7]);
        h.tap(bar, name);
        assert.equal(h.launched.at(-1).intent.component, app.component);
        assert.equal(h.launched.at(-1).display, display);
    }
    const climate = center.views.screen_up_icon_3;
    assert.equal(climate.background, climate.stock);
    assert.equal(h.tap(center, 'screen_up_icon_3'), 'oem');
});

test('Controls entries draw the app panel glyph without a plate and keep a rounded pressed ripple', () => {
    const glyph = 0x7f080042;
    const h = harness(config({mainApps:{kind:'CONTROLS_APPS'}, navbar01:{kind:'START_VOICE'}, navbar02:action}),
        {glyphs:{'org.openvoyah.controls':glyph}});
    const bar = h.bar(0);
    for (const name of ['screen_up_all_app_icon', 'screen_up_icon_1']) {
        const {background} = bar.views[name];
        assert.deepEqual([background.layer.icon.glyph, background.layer.icon.packageName], [glyph, 'org.openvoyah.controls']);
        assert.equal(background.layer.layers.length, 1);
        // As tall as the 56 px app icons beside it, so the wide mark runs wider instead of shrinking.
        assert.deepEqual(background.layer.size, [65,56]);
        assert.deepEqual(background.layer.gravity, [0, 17]);
        assert.equal(background.color, 0x26ffffff);
        // The glyph paints only its strokes, so the ripple gets the button's rounded bounds as its mask.
        assert.equal(background.mask.color, -1);
        assert.equal(background.mask.radius, 90 * 0.12);
    }
    const music = bar.views.screen_up_icon_2;
    assert.equal(music.background.layer.icon.component, action.component);
    assert.equal(music.background.mask, null);
    h.theme(bar);
    assert.equal(bar.views.screen_up_all_app_icon.background.layer.icon.glyph, glyph);
    const token = 'b'.repeat(32);
    h.setConfig({schema:1, enabled:false, restoreIcons:token});
    h.tick();
    for (const view of Object.values(bar.views)) assert.equal(view.background, view.stock);
    assert.ok(h.logs.includes('OVC_PANEL_ICONS_RESTORED ' + token));
});

test('panel glyphs stay inside their button', () => {
    for (const [glyphSize, size] of [[[348, 100], [116,33]], [[100, 200], [28,56]], [[200, 200], [56,56]]]) {
        const h = harness(config({mainApps:{kind:'CONTROLS_APPS'}}), {glyphs:{'org.openvoyah.controls':0x7f080042}, glyphSize});
        assert.deepEqual(h.bar(0).views.screen_up_all_app_icon.background.layer.size, size);
    }
});

test('icons Controls published for the panel win over every other icon and follow their version', () => {
    const navigator = {kind:'LAUNCH_APP', component:'ru.yandex.yandexnavi/.core.NavigatorActivity'};
    const player = {kind:'LAUNCH_APP', component:'com.example.player/.Main'};
    const actions = {navbar01:navigator, navbar02:player, mainApps:{kind:'CONTROLS_APPS'}};
    const options = {glyphs:{'org.openvoyah.controls':0x7f080042},
        panelIcons:{schema:1, icons:{'ru.yandex.yandexnavi':'arrow', 'org.openvoyah.controls':'wings'}}};
    const h = harness({schema:1, enabled:true, actions, customIcons:'v1'}, options);
    const bar = h.bar(0);
    for (const [name, png] of [['screen_up_icon_1', 'arrow'], ['screen_up_all_app_icon', 'wings']]) {
        const {background} = bar.views[name];
        assert.equal(background.layer.icon.bitmap.png, png);
        assert.deepEqual(background.layer.size, [56,56]);
        assert.equal(background.mask.radius, 90 * 0.12);
    }
    // An app without a published icon keeps its own.
    assert.equal(bar.views.screen_up_icon_2.background.layer.icon.component, player.component);
    assert.equal(h.iconReads, 1);
    assert.equal(h.decodes, 2);
    h.theme(bar);
    assert.equal(h.iconReads, 1);
    assert.equal(h.decodes, 2);
    // A new version is read again; without one the other icons return.
    options.panelIcons = {schema:1, icons:{'com.example.player':'note'}};
    h.setConfig({schema:1, enabled:true, actions, customIcons:'v2'});
    h.tick();
    assert.equal(h.iconReads, 2);
    assert.equal(bar.views.screen_up_icon_2.background.layer.icon.bitmap.png, 'note');
    assert.equal(bar.views.screen_up_icon_1.background.layer.icon.component, navigator.component);
    assert.equal(bar.views.screen_up_all_app_icon.background.layer.icon.glyph, 0x7f080042);
    h.setConfig({schema:1, enabled:true, actions});
    h.tick();
    assert.equal(bar.views.screen_up_icon_2.background.layer.icon.component, player.component);
    const token = 'd'.repeat(32);
    h.setConfig({schema:1, enabled:false, restoreIcons:token});
    h.tick();
    for (const view of Object.values(bar.views)) assert.equal(view.background, view.stock);
});

test('a missing, damaged or unreadable published icon document leaves the other icons', () => {
    const player = {kind:'LAUNCH_APP', component:'com.example.player/.Main'};
    for (const panelIcons of [undefined, {schema:2, icons:{'com.example.player':'note'}}, {schema:1, icons:null},
        {schema:1, icons:{'com.example.player':'broken'}}, {schema:1, icons:{'com.example.player':7}}]) {
        const h = harness({schema:1, enabled:true, actions:{navbar02:player}, customIcons:'v1'}, {panelIcons});
        const {background} = h.bar(0).views.screen_up_icon_2;
        assert.equal(background.layer.icon.component, player.component);
        assert.equal(background.mask, null);
    }
});

test('the app grid icon style colours the panel icons, follows changes live and leaves the ripple', () => {
    const matrix = Array.from({length: 20}, (_, index) => index / 10);
    const player = {kind:'LAUNCH_APP', component:'com.example.player/.Main'};
    const actions = {navbar02:player, mainApps:{kind:'CONTROLS_APPS'}};
    const h = harness({schema:1, enabled:true, actions, iconMatrix:matrix}, {glyphs:{'org.openvoyah.controls':0x7f080042}});
    const bar = h.bar(0);
    for (const name of ['screen_up_icon_2', 'screen_up_all_app_icon']) {
        const {background} = bar.views[name];
        assert.deepEqual([...background.layer.filter.matrix], matrix);
        assert.equal(background.color, 0x26ffffff);
    }
    h.setConfig({schema:1, enabled:true, actions});
    h.tick();
    assert.equal(bar.views.screen_up_icon_2.background.layer.filter, undefined);
    assert.equal(bar.views.screen_up_icon_2.background.layer.icon.component, player.component);
    h.setConfig({schema:1, enabled:true, actions, iconMatrix:matrix});
    h.tick();
    assert.deepEqual([...bar.views.screen_up_icon_2.background.layer.filter.matrix], matrix);
    const token = 'e'.repeat(32);
    h.setConfig({schema:1, enabled:false, restoreIcons:token});
    h.tick();
    for (const view of Object.values(bar.views)) assert.equal(view.background, view.stock);
});

test('an icon matrix that is not 20 finite numbers leaves the panel icons as they are', () => {
    const player = {kind:'LAUNCH_APP', component:'com.example.player/.Main'};
    for (const iconMatrix of [null, 'monochrome', Array(19).fill(1), [...Array(19).fill(1), null], [...Array(19).fill(1), Infinity]]) {
        const h = harness({schema:1, enabled:true, actions:{navbar02:player}, iconMatrix});
        const {background} = h.bar(0).views.screen_up_icon_2;
        assert.equal(background.layer.icon.component, player.component);
        assert.equal(background.layer.filter, undefined);
    }
});

test('a missing or unreadable panel glyph falls back to the launcher icon', () => {
    const component = 'org.openvoyah.controls/org.openvoyah.controls.MainActivity';
    for (const options of [{failGlyph:true}, {missingGlyph:true}]) {
        const h = harness(config({mainApps:{kind:'CONTROLS_APPS'}}), {glyphs:{'org.openvoyah.controls':0x7f080042}, ...options});
        const {background} = h.bar(0).views.screen_up_all_app_icon;
        assert.equal(background.layer.icon.component, component);
        assert.deepEqual(background.layer.size, [56,28]);
        assert.equal(background.mask, null);
        assert.ok(!h.logs.some(line => line.includes('OVC_PANEL_ICONS_ERROR')));
    }
});

test('assignment changes and OEM theme reload refresh icons and disabling restores stock', () => {
    const h = harness(config({navbar01:action}));
    const bar = h.bar(0), view = bar.views.screen_up_icon_1;
    assert.equal(view.background.layer.icon.component, action.component);
    h.theme(bar);
    assert.equal(view.background.layer.icon.component, action.component);
    const alternative = {kind:'LAUNCH_APP', component:'test.maps/.Maps'};
    h.setConfig(config({navbar01:alternative}));
    h.tick();
    assert.equal(view.background.layer.icon.component, alternative.component);
    const previousDraws = view.draws;
    h.tick();
    assert.equal(view.draws, previousDraws);
    h.setConfig({schema:2,enabled:true,actions:{navbar01:alternative}});
    h.tick();
    assert.equal(view.background, view.stock);
    assert.equal(view.isLongClickable(), false);
    h.setConfig(config({navbar01:alternative}));
    h.tick();
    assert.equal(view.background.layer.icon.component, alternative.component);
    const token = 'a'.repeat(32);
    h.setConfig({schema:1,enabled:false,restoreIcons:token});
    h.tick();
    assert.equal(view.background, view.stock);
    assert.equal(view.isLongClickable(), false);
    assert.ok(h.logs.includes('OVC_PANEL_ICONS_RESTORED ' + token));
    assert.equal(h.tap(bar, 'screen_up_icon_1'), 'oem');
    h.release(bar);
    h.setConfig(config({navbar01:alternative}));
    h.tick();
    assert.equal(view.background, view.stock);
});

test('reassigning and rebuilding the bar restore the exact previous hold flags and backgrounds', () => {
    const h = harness(config({navbar01:action}), {stockHolds:['screen_up_icon_2']});
    const bar = h.bar(0), navigation = bar.views.screen_up_icon_1, music = bar.views.screen_up_icon_2;
    assert.equal(navigation.isLongClickable(), true);
    h.setConfig(config({navbar02:action}));
    h.tick();
    assert.equal(navigation.isLongClickable(), false);
    assert.equal(navigation.background, navigation.stock);
    assert.equal(music.isLongClickable(), true);
    assert.equal(music.background.layer.icon.component, action.component);
    h.replace(bar, 'mScreenUpItemView2', 'screen_up_icon_2');
    assert.equal(music.isLongClickable(), true);
    assert.equal(music.background, music.stock);
    const replacement = bar.views.screen_up_icon_2;
    assert.equal(replacement.background.layer.icon.component, action.component);
    h.release(bar);
    assert.equal(replacement.isLongClickable(), true);
    assert.equal(replacement.background, replacement.stock);
});

test('a release token waits for native hold restoration and retries a failed restore', () => {
    const options = {};
    const h = harness(config({navbar01:action}), options);
    const bar = h.bar(0), view = bar.views.screen_up_icon_1;
    h.select(bar, 'com.example.player', '.Main');
    assert.equal(bar.checked, view.getId());
    const token = 'b'.repeat(32);
    const ack = 'OVC_PANEL_ICONS_RESTORED ' + token;
    options.failRestore = true;
    h.setConfig({schema:1, enabled:false, restoreIcons:token});
    h.tick();
    assert.equal(h.logs.includes(ack), false);
    assert.equal(view.isLongClickable(), true);
    assert.equal(bar.checked, -1);
    assert.equal(h.tap(bar, 'screen_up_icon_1'), 'oem');
    options.failRestore = false;
    h.tick();
    h.tick();
    assert.equal(h.logs.filter(log => log === ack).length, 1);
    assert.equal(view.isLongClickable(), false);
    assert.equal(view.background, view.stock);
});

test('an unavailable app keeps the stock action and a failed tap keeps an assigned icon and hold', () => {
    const missing = harness(config({navbar01:action}), {missing:action.component, failLaunch:true});
    const initial = missing.bar(0), first = initial.views.screen_up_icon_1;
    assert.equal(first.background, first.stock);
    assert.equal(first.isLongClickable(), false);
    assert.equal(missing.tap(initial, 'screen_up_icon_1'), 'oem');

    const options = {failLaunch:true};
    const failing = harness(config({navbar01:action, navbar02:action}), options);
    const bar = failing.bar(0), navigation = bar.views.screen_up_icon_1;
    assert.notEqual(navigation.background, navigation.stock);
    assert.equal(failing.tap(bar, 'screen_up_icon_1'), 'oem');
    assert.equal(navigation.background.layer.icon.component, action.component);
    assert.equal(navigation.isLongClickable(), true);
    options.failLaunch = false;
    failing.tap(bar, 'screen_up_icon_1');
    assert.equal(failing.launched.at(-1).intent.component, action.component);
    assert.equal(bar.views.screen_up_icon_2.background.layer.icon.component, action.component);
    assert.equal(failing.originalCalls, 1);
});

test('a launcher without the confirmed theme method still handles clicks', () => {
    const h = harness(config({navbar01:action}), {noTheme:true});
    const bar = h.bar(0);
    assert.equal(bar.views.screen_up_icon_1.background, bar.views.screen_up_icon_1.stock);
    h.tap(bar, 'screen_up_icon_1');
    assert.equal(h.launched[0].intent.component, action.component);
    assert.equal(bar.views.screen_up_icon_1.isLongClickable(), true);
    const token = 'c'.repeat(32);
    h.setConfig({schema:1, enabled:false, restoreIcons:token});
    h.tick();
    assert.ok(h.logs.includes('OVC_PANEL_ICONS_RESTORED ' + token));
    assert.equal(bar.views.screen_up_icon_1.isLongClickable(), false);
});

test('selection follows the exact foreground component on its own display', () => {
    const h = harness(config({ navbar14: action }));
    const driver = h.bar(0);
    const passenger = h.bar(1);
    const player = passenger.views.screen_up_icon_3;
    h.select(driver, 'com.example.player', 'com.example.player.Main');
    assert.equal(driver.checked, -1);
    h.select(passenger, 'com.example.player', 'com.example.player.Main');
    assert.equal(passenger.checked, player.getId());
    assert.equal(passenger.stockUpdates, 1);
    // The launcher's own slider marks the checked button; the icon adds no plate of its own.
    assert.equal(player.background.layer.layers.length, 1);
    assert.equal(player.background.layer.layers[0].component, action.component);
    h.select(passenger, 'com.example.player', '.OtherActivity');
    assert.equal(passenger.checked, -1);
    h.select(passenger, 'com.example.player', '.Main');
    assert.equal(passenger.checked, player.getId());
    h.setConfig(config({}));
    passenger.stockChecked = 30;
    h.select(passenger, 'com.example.player', '.Main');
    assert.equal(passenger.checked, 30);
    assert.equal(passenger.stockUpdates, 4);
});

test('missing foreground selection callback preserves icon and tap support', () => {
    const h = harness(config({ navbar02: action }), {noSelection:true});
    const bar = h.bar(0);
    assert.equal(bar.views.screen_up_icon_2.background.layer.icon.component, action.component);
    h.tap(bar, 'screen_up_icon_2');
    assert.equal(h.launched.length, 1);
});

test('every central app shortcut supplies the OEM panel width to the window agent', () => {
    const component = 'org.example.navigator/.Main';
    const action = {kind:'LAUNCH_APP',component};
    const h = harness({schema:1,enabled:true,actions:{navbar01:action,navbar02:action,navbar12:action}});
    const central = h.bar(0), passenger = h.bar(1);
    central.mLp = {value:{width:{value:171}}};
    passenger.mLp = {value:{width:{value:165}}};
    h.tap(central, 'screen_up_icon_1');
    h.tap(central, 'screen_up_icon_2');
    h.tap(passenger, 'screen_up_icon_1');
    assert.equal(h.launched[0].intent.extras['org.openvoyah.controls.extra.LEFT_PANEL_PX'], 171);
    assert.equal(h.launched[1].intent.extras['org.openvoyah.controls.extra.LEFT_PANEL_PX'], 171);
    assert.equal(h.launched[2].intent.extras, undefined);
});

test('click, hold and selection failures are bounded error lines with their slot instead of logcat text', () => {
    const options = {failLaunch:true};
    const h = harness(config({navbar01:action}), options);
    for (let press = 0; press < 3; press++) assert.equal(h.tap(h.bar(0), 'screen_up_icon_1'), 'oem');
    assert.equal(h.originalCalls, 3);
    options.failLaunch = false;
    const broken = h.bar(0), view = broken.views.screen_up_icon_1;
    view.getResources = () => { throw new Error('java.lang.IllegalStateException: private resources'); };
    assert.equal(h.holdView(view), false);
    assert.equal(h.originalHolds, 1);
    options.failNative = true;
    assert.equal(h.holdView(h.bar(0).views.screen_up_icon_1, 18, 24), true);
    options.failNative = false;
    const selecting = h.bar(0);
    selecting.mScreenUpRadioGroup = {get value() { throw new Error('java.lang.IllegalStateException: private group'); }};
    h.select(selecting, 'com.example.player', '.Main');
    assert.equal(selecting.stockUpdates, 1);
    assert.deepEqual(h.logs.filter(line => line.startsWith('OVC_PANEL_ERROR')), [
        'OVC_PANEL_ERROR stage=click kind=Error slot=navbar01',
        'OVC_PANEL_ERROR stage=hold kind=IllegalStateException',
        'OVC_PANEL_ERROR stage=hold kind=IllegalStateException slot=navbar01',
        'OVC_PANEL_ERROR stage=selection kind=IllegalStateException',
    ]);
    assert.equal(h.logs.some(line => line.includes('private') || line.includes('Activity not found')), false);
});

test('a failed installation resets every hook even when dispose throws and retries in 30 s', () => {
    const options = {failChoose:true, failDispose:true};
    const h = harness(config({navbar01:action}), options);
    const {click, init, initDown, selection, holds, theme, release} = h.hooks;
    for (const hook of [click, init, initDown, selection, ...holds, theme, release]) assert.equal(hook.implementation, null);
    assert.deepEqual(h.retries.map(retry => retry.ms), [30000]);
    assert.deepEqual(h.logs.filter(line => line.startsWith('OVC_')), [
        'OVC_HOME_CARD_ERROR stage=install kind=ClassNotFoundException',
        'OVC_HOME_WEATHER_ERROR stage=install kind=ClassNotFoundException',
        'OVC_HOME_MEDIA_ERROR stage=install kind=ClassNotFoundException',
        'OVC_PANEL_ERROR stage=install kind=IllegalStateException',
        'OVC_PANEL_ERROR stage=rollback kind=IllegalStateException',
        'OVC_PANEL_ERROR stage=media_retry_rollback kind=IllegalStateException',
    ]);
    options.failChoose = false; options.failDispose = false;
    h.retries[0].fn();
    h.click(0, 'screen_up_icon_1');
    assert.equal(h.launched.length, 1);
    assert.equal(h.originalCalls, 0);
    assert.equal(h.logs.filter(line => line === 'OVC_PANEL_SELECTION_READY').length, 1);
});

test('selection readiness is announced only after the rest of the installation succeeded', () => {
    const h = harness(config({navbar01:action}), {existing:[0]});
    const ready = h.logs.findIndex(line => line.startsWith('OVC_READY NavigationBar'));
    assert.ok(ready >= 0);
    assert.deepEqual(h.logs.slice(ready + 1).filter(line => line.startsWith('OVC_')), ['OVC_PANEL_SELECTION_READY']);
    assert.equal(harness(config({navbar01:action}), {noSelection:true}).logs.includes('OVC_PANEL_SELECTION_READY'), false);
});

const lowered = {
    home: 'screen_down_home_icon',
    center: config({navbar01:action, navbar02:{kind:'LAUNCH_APP', component:'org.example.music/.Main'},
        mainHome:{kind:'LAUNCH_APP', component:'org.example.home/.Main'}, mainApps:{kind:'CONTROLS_APPS'}})
};

test('the lowered menu Home takes the Home slot and assigned positions follow it in panel order', () => {
    const h = harness(lowered.center), bar = h.bar(0), group = h.lowered(bar);
    const home = bar.views[lowered.home];
    assert.equal(home.background.layer.icon.component, 'org.example.home/.Main');
    assert.equal(home.isLongClickable(), true);
    assert.deepEqual(group.children.slice(0, 4).map(view => view.getId()), [home.getId(),
        ...['screen_up_icon_1', 'screen_up_icon_2', 'screen_up_all_app_icon'].map(name => bar.views[name].getId())]);
    assert.ok(group.children[4].phone);
    assert.deepEqual(h.added(bar).map(view => view.background.layer.icon.component),
        [action.component, 'org.example.music/.Main', 'org.openvoyah.controls/org.openvoyah.controls.MainActivity']);
    for (const view of h.added(bar)) {
        assert.deepEqual([view.params.width.value, view.params.height.value, view.params.topMargin.value], [116, 90, 32]);
        assert.equal(view.isLongClickable(), true);
        assert.equal(view.mListenerInfo.value.mOnClickListener.value, bar);
    }
    assert.equal(h.added(bar)[0].description, 'label ' + action.component);
    assert.deepEqual([group.params.topMargin.value, group.params.bottomMargin.value], [0, 0]);
    assert.equal(h.logs.some(line => line.startsWith('OVC_PANEL') && line.includes('ERROR')), false);
});

test('only assigned positions get a lowered button, and five passenger buttons close up to fit the frame', () => {
    const h = harness(config({navbar02:action})), center = h.bar(0);
    assert.deepEqual(h.added(center).map(view => view.getId()), [center.views.screen_up_icon_2.getId()]);
    assert.equal(center.views[lowered.home].background, center.views[lowered.home].stock);
    const all = harness(config(Object.fromEntries(['navbar11', 'navbar12', 'navbar13', 'navbar14', 'navbar15']
        .map(slot => [slot, action]))));
    const passenger = all.bar(1), buttons = all.added(passenger);
    assert.equal(buttons.length, 4);
    // 560 - 2 x 16 padding - 5 x 90 leaves 78 px for four gaps.
    assert.deepEqual(buttons.map(view => view.params.topMargin.value), [19, 19, 19, 19]);
    assert.equal(passenger.views[lowered.home].background.layer.icon.component, action.component);
});

test('lowered buttons launch on their display while hold and a failed launch run the mirrored OEM click once', () => {
    for (const screen of [0, 1]) {
        const slot = screen === 0 ? 'navbar01' : 'navbar12';
        const h = harness(config({[slot]:action})), bar = h.bar(screen), [button] = h.added(bar);
        h.tapView(bar, button);
        assert.deepEqual([h.launched.length, h.launched[0].display, h.launched[0].intent.component], [1, screen, action.component]);
        assert.equal(h.originalCalls, 0);
        for (const coordinates of [[], [18, 24]]) assert.equal(h.holdView(button, ...coordinates), true);
        assert.equal(h.originalCalls, 2);
        assert.ok(h.originalViews.every(view => view === bar.views.screen_up_icon_1));
        assert.equal(h.originalHolds, 0);
    }
    const options = {failLaunch:true};
    const h = harness(config({mainApps:{kind:'CONTROLS_APPS'}}), options), bar = h.bar(0), [button] = h.added(bar);
    assert.equal(h.tapView(bar, button), 'oem');
    assert.deepEqual([h.originalCalls, h.originalViews[0]], [1, bar.views.screen_up_all_app_icon]);
    assert.equal(h.added(bar)[0], button);
    assert.equal(button.parent, h.lowered(bar));
    assert.deepEqual([h.lowered(bar).params.topMargin.value, h.lowered(bar).params.bottomMargin.value], [0, 0]);
    options.failLaunch = false;
    h.tapView(bar, button);
    assert.equal(h.launched.at(-1).intent.action, 'org.openvoyah.controls.action.OPEN_APPS');
    assert.equal(h.originalCalls, 1);
});

test('the lowered Home keeps its own OEM click for hold and failed launches', () => {
    const h = harness(config({mainHome:action}), {failLaunch:true}), bar = h.bar(0);
    h.holdAndRelease(bar, lowered.home);
    assert.deepEqual([h.originalCalls, h.originalViews[0]], [1, bar.views[lowered.home]]);
    assert.equal(h.tap(bar, lowered.home), 'oem');
    assert.equal(h.originalViews[1], bar.views[lowered.home]);
    assert.equal(bar.views[lowered.home].background.layer.icon.component, action.component);
});

test('the lower Controls button survives Navigator failure and is recreated once if the launcher removes it', () => {
    const navigator = {kind:'LAUNCH_APP', component:'ru.yandex.yandexnavi/.NavigatorActivity'};
    const options = {failLaunch:true, failNative:true};
    const h = harness(config({navbar01:navigator, mainApps:{kind:'CONTROLS_APPS'}}), options);
    const bar = h.bar(0);
    h.tick();
    const group = h.lowered(bar), [navigation, controls] = h.added(bar);
    assert.doesNotThrow(() => h.tapView(bar, navigation));
    assert.equal(h.originalCalls, 1);
    assert.ok(h.logs.includes('OVC_PANEL_ERROR stage=fallback kind=IllegalStateException slot=navbar01'));
    options.failLaunch = false;
    h.tapView(bar, controls);
    h.tapView(bar, navigation);
    assert.deepEqual(h.launched.map(launch => launch.intent.component),
        ['org.openvoyah.controls/org.openvoyah.controls.MainActivity', navigator.component]);
    group.removeView(controls);
    h.tick(30_000);
    const [sameNavigation, recovered] = h.added(bar);
    assert.equal(sameNavigation, navigation);
    assert.notEqual(recovered, controls);
    h.tapView(bar, recovered);
    assert.equal(h.launched.at(-1).intent.action, 'org.openvoyah.controls.action.OPEN_APPS');
    h.tick(30_000);
    assert.deepEqual(h.added(bar), [navigation, recovered]);
    assert.equal(h.originalCalls, 1);
});

test('Controls regains its icon and hold after an OEM redraw and stays cleared after an explicit reset', () => {
    const h = harness(config({mainApps:{kind:'CONTROLS_APPS'}, navbar02:action})), bar = h.bar(0);
    h.tick();
    const controls = bar.views.screen_up_all_app_icon, music = bar.views.screen_up_icon_2;
    const musicDraws = music.draws;
    controls.setBackground(controls.stock);
    controls.setLongClickable(false);
    h.tick(30_000);
    assert.equal(controls.background.layer.icon.component, 'org.openvoyah.controls/org.openvoyah.controls.MainActivity');
    assert.equal(controls.isLongClickable(), true);
    assert.equal(music.draws, musicDraws);
    h.setConfig(config({navbar02:action})); h.tick();
    h.tick(30_000);
    assert.equal(controls.background, controls.stock);
    assert.equal(h.tap(bar, 'screen_up_all_app_icon'), 'oem');
    assert.equal(h.added(bar).some(view => view.getId() === controls.getId()), false);
});

test('selection marks the assigned button in each radio group and restores both', () => {
    const h = harness(lowered.center), bar = h.bar(0), [navigation] = h.added(bar);
    h.select(bar, 'com.example.player', '.Main');
    assert.equal(bar.checked, bar.views.screen_up_icon_1.getId());
    assert.equal(bar.downChecked, navigation.getId());
    h.select(bar, 'org.example.home', '.Main');
    assert.equal(bar.checked, bar.views.screen_up_home_icon.getId());
    assert.equal(bar.downChecked, bar.views[lowered.home].getId());
    bar.stockChecked = 3; bar.stockDownChecked = 4;
    h.select(bar, 'com.example.other', '.Main');
    assert.deepEqual([bar.checked, bar.downChecked], [3, 4]);
    // Clearing the assignment hands a still-checked button's group back before the button leaves it.
    h.select(bar, 'com.example.player', '.Main');
    assert.equal(bar.downChecked, navigation.getId());
    h.setConfig(config({})); h.tick();
    assert.deepEqual([bar.checked, bar.downChecked], [3, 4]);
    assert.equal(h.added(bar).length, 0);
});

test('a lowered button checked outside our selection is unchecked before it is removed', () => {
    const h = harness(config({navbar01:action})), bar = h.bar(0), [button] = h.added(bar);
    bar.downChecked = button.getId();
    h.setConfig(config({})); h.tick();
    assert.equal(bar.downChecked, -1);
    assert.equal(button.parent, null);
});

test('reassigning, theme reload and rebuilt views keep exactly one lowered button per assignment', () => {
    const h = harness(lowered.center), bar = h.bar(0), group = h.lowered(bar);
    const ids = () => group.children.map(view => view.phone ? 'phone' : view.getId());
    const before = ids();
    assert.equal(before.length, 5);
    h.theme(bar);
    assert.deepEqual(ids(), before);
    h.replace(bar, 'mScreenUpItemView2', 'screen_up_icon_2');
    assert.deepEqual(ids(), before);
    h.setConfig(config({navbar02:action})); h.tick();
    assert.deepEqual(ids(), [bar.views[lowered.home].getId(), bar.views.screen_up_icon_2.getId(), 'phone']);
    for (let i = 0; i < 3; i++) h.tick();
    assert.equal(h.added(bar).length, 1);
    assert.equal(group.children.length, 3);
});

test('clearing, disabling, a release token and release restore the lowered menu', () => {
    const token = '0123456789abcdef0123456789abcdef';
    for (const [next, release] of [[config({}), false], [{schema:1, enabled:false, restoreIcons:token}, false], [null, true]]) {
        const h = harness(lowered.center), bar = h.bar(0), group = h.lowered(bar), home = bar.views[lowered.home];
        if (release) h.release(bar);
        else { h.setConfig(next); h.tick(); }
        assert.equal(group.children.length, 2);
        assert.equal(group.children[0], home);
        assert.ok(group.children[1].phone);
        assert.equal(home.background, home.stock);
        assert.equal(home.isLongClickable(), false);
        assert.deepEqual([group.params.topMargin.value, group.params.bottomMargin.value], [142, 142]);
        if (next?.restoreIcons) assert.ok(h.logs.includes('OVC_PANEL_ICONS_RESTORED ' + token));
    }
});

test('a lowered button that cannot be removed holds the release token and is retried', () => {
    const token = '0123456789abcdef0123456789abcdef', options = {};
    const h = harness(lowered.center, options), bar = h.bar(0);
    options.failRemoveView = true;
    h.setConfig({schema:1, enabled:false, restoreIcons:token}); h.tick(); h.tick();
    assert.equal(h.logs.includes('OVC_PANEL_ICONS_RESTORED ' + token), false);
    assert.equal(h.added(bar).length, 3);
    assert.equal(h.lowered(bar).params.topMargin.value, 0);
    options.failRemoveView = false; h.tick();
    assert.equal(h.added(bar).length, 0);
    assert.equal(h.lowered(bar).params.topMargin.value, 142);
    assert.ok(h.logs.includes('OVC_PANEL_ICONS_RESTORED ' + token));
});

test('a lowered menu that refuses buttons keeps its Home and the normal panel without redrawing them', () => {
    for (const failure of ['failAddView', 'failAddedIcon']) {
        const options = {[failure]:true};
        const h = harness(lowered.center, options), bar = h.bar(0), group = h.lowered(bar);
        h.tick();
        const draws = bar.views.screen_up_icon_1.draws;
        for (let i = 0; i < 3; i++) h.tick();
        assert.equal(bar.views.screen_up_icon_1.draws, draws);
        assert.equal(h.added(bar).length, 0);
        assert.equal(group.children.length, 2);
        assert.deepEqual([group.params.topMargin.value, group.params.bottomMargin.value], [142, 142]);
        assert.equal(bar.views[lowered.home].background.layer.icon.component, 'org.example.home/.Main');
        h.tap(bar, 'screen_up_icon_1');
        assert.equal(h.launched.at(-1).intent.component, action.component);
        const errors = h.logs.filter(line => line.startsWith('OVC_PANEL_ICONS_ERROR'));
        assert.deepEqual(errors, ['navbar01', 'navbar02', 'mainApps']
            .map(slot => 'OVC_PANEL_ICONS_ERROR stage=lowered kind=IllegalStateException slot=' + slot));
        assert.equal(h.logs.some(line => line.includes('private')), false);
        options[failure] = false;
        h.tick(30_000);
        assert.equal(h.added(bar).length, 3);
        assert.equal(bar.views.screen_up_icon_1.draws, draws);
        h.tick(30_000);
        assert.equal(h.added(bar).length, 3);
    }
});

test('launchers without the lowered menu or its button class keep the normal panel', () => {
    for (const options of [{noLowered:true}, {noButtonClass:true}]) {
        const h = harness(lowered.center, options), bar = h.bar(0);
        h.tap(bar, 'screen_up_icon_1');
        assert.equal(h.launched.at(-1).intent.component, action.component);
        assert.equal(bar.views.screen_up_icon_1.background.layer.icon.component, action.component);
        const errors = h.logs.filter(line => line.startsWith('OVC_PANEL') && line.includes('ERROR'));
        if (options.noLowered) assert.deepEqual(errors, []);
        else {
            assert.deepEqual(errors, ['OVC_PANEL_ICONS_ERROR stage=lowered kind=ClassNotFoundException']);
            assert.equal(bar.mScreenDownRadioGroup.value.children.length, 2);
            assert.equal(bar.views[lowered.home].background.layer.icon.component, 'org.example.home/.Main');
        }
    }
});

test('a bar built while the agent runs gets its lowered buttons once the OEM inflates the lowered menu', () => {
    const h = harness(lowered.center, {lateLowered:true}), bar = h.bar(0);
    assert.equal(bar.mScreenDownRadioGroup, undefined);
    assert.equal(bar.views.screen_up_icon_1.background.layer.icon.component, action.component);
    h.initDown(bar);
    assert.equal(h.added(bar).length, 3);
    assert.equal(bar.views[lowered.home].background.layer.icon.component, 'org.example.home/.Main');
    h.tick();
    assert.equal(h.added(bar).length, 3);
});

test('the lowered display state reaches Controls once per change and leaves with the agent', () => {
    const key = 'org.openvoyah.controls.screenLowered';
    const h = harness(config({}), {liftState:1}), center = h.bar(0), passenger = h.bar(1);
    assert.deepEqual(h.written, [[key, '1']]);
    h.lift(center, 1); h.lift(passenger, 2);
    assert.deepEqual(h.written, [[key, '1']]);
    h.lift(center, 2); h.lift(center, 2);
    assert.deepEqual(h.written, [[key, '1'], [key, '0']]);
    assert.equal(center.liftType, 2);
    h.lift(center, 1);
    assert.deepEqual(h.written.at(-1), [key, '1']);
    // A failed installation removes the value, so Controls falls back to its full-height grid.
    const failed = harness(config({}), {failChoose:true, liftState:1});
    assert.deepEqual(failed.written, [[key, '1'], [key, null]]);
    assert.equal(failed.hooks.lift.implementation, null);
});

test('an unreadable start state or a refused write is reported and keeps the panel', () => {
    for (const options of [{failLiftState:true}, {failPut:true, liftState:1}, {noLift:true}]) {
        const h = harness(config({navbar01:action}), options), bar = h.bar(0);
        h.tap(bar, 'screen_up_icon_1');
        assert.equal(h.launched.at(-1).intent.component, action.component);
        assert.deepEqual(h.written, []);
        if (options.failPut) { h.lift(bar, 1); assert.deepEqual(h.written, []); }
        const errors = h.logs.filter(line => line.startsWith('OVC_PANEL_ERROR'));
        assert.deepEqual(errors, options.failPut ? [] : ['OVC_PANEL_ERROR stage=screen_lift kind='
            + (options.noLift ? 'TypeError' : 'RuntimeException')]);
    }
});

test('an added lowered button carries the OEM tags of its normal button and a slot tag', () => {
    const h = harness(lowered.center), bar = h.bar(0);
    const [navigation, music, apps] = h.added(bar);
    for (const [button, resource, slot] of [[navigation, 'screen_up_icon_1', 'navbar01'], [music, 'screen_up_icon_2', 'navbar02'],
        [apps, 'screen_up_all_app_icon', 'mainApps']]) {
        assert.equal(button.getTag(), 'org.openvoyah.controls.lowered:' + slot);
        assert.equal(button.getTag(1001), bar.views[resource].getTag(1001));
    }
    assert.equal(navigation.getTag(1002), 'package:screen_up_icon_1');
});

test('the car crash path: OEM code reached with an added button no longer fails', () => {
    // Boot 211: with the display lowered, the OEM onClick got the added navigation button itself and its missing
    // subtype crashed the launcher. Without any agent hook the button now behaves like its normal button.
    const h = harness(config({navbar01:action})), bar = h.bar(0), [button] = h.added(bar);
    h.lift(bar, 1);
    assert.equal(h.oem(bar, button), 'oem');
    assert.equal(h.originalViews[0], button);
    // The same click with the agent in place never reaches OEM code with the button.
    h.tapView(bar, button);
    assert.equal(h.launched.at(-1).intent.component, action.component);
    assert.equal(h.originalCalls, 1);
});

test('an added button this agent does not track runs its assignment or its normal OEM click, never its own', () => {
    for (const assigned of [true, false]) {
        const h = harness(config(assigned ? {navbar01:action} : {navbar02:action})), bar = h.bar(0), group = h.lowered(bar);
        // A button left behind by an instance that was unloaded without restoring the menu.
        const tracked = h.added(bar)[0];
        const orphan = Object.assign(Object.create(Object.getPrototypeOf(tracked)), tracked, {
            equals(other) { return other === this; }, tags: {}, plainTag: 'org.openvoyah.controls.lowered:navbar01'});
        orphan.id = bar.views.screen_up_icon_1.getId();
        group.children.splice(1, 0, orphan);
        orphan.parent = group;
        h.tapView(bar, orphan);
        if (assigned) {
            assert.equal(h.launched.at(-1).intent.component, action.component);
            assert.equal(h.originalCalls, 0);
        } else {
            assert.deepEqual([h.launched.length, h.originalCalls], [0, 1]);
            assert.equal(h.originalViews[0], bar.views.screen_up_icon_1);
        }
        assert.ok(h.originalViews.every(view => !view.added));
    }
});

test('an added button without a normal view to stand for does nothing', () => {
    const h = harness(config({navbar01:action}), {missingFields:['mScreenUpAllAppView']}), bar = h.bar(0), group = h.lowered(bar);
    const template = h.added(bar)[0];
    const orphan = Object.assign(Object.create(Object.getPrototypeOf(template)), template, {
        equals(other) { return other === this; }, tags: {}, plainTag: 'org.openvoyah.controls.lowered:mainApps'});
    group.children.push(orphan);
    orphan.parent = group;
    h.setConfig(config({}));
    assert.equal(h.tapView(bar, orphan), undefined);
    assert.deepEqual([h.launched.length, h.originalCalls], [0, 0]);
});

test('buttons a previous agent instance left in the lowered menu are removed before ours are added', () => {
    const h = harness(lowered.center), bar = h.bar(0), group = h.lowered(bar);
    const before = h.added(bar).length;
    // The next instance finds the menu as the last one left it.
    const second = harness(lowered.center);
    const nav = second.bar(0);
    const leftover = h.added(bar).map(button => Object.assign(Object.create(Object.getPrototypeOf(button)), button,
        {equals(other) { return other === this; }}));
    const downGroup = second.lowered(nav);
    downGroup.children.splice(1, 0, ...leftover);
    leftover.forEach(button => { button.parent = downGroup; });
    second.setConfig(config({navbar02:action})); second.tick();
    assert.equal(before, 3);
    assert.equal(second.added(nav).length, 1);
    assert.ok(leftover.every(button => !downGroup.children.includes(button)));
    assert.ok(second.logs.includes('OVC_PANEL_ICONS_NOTICE stage=lowered_orphans count=3'));
});
