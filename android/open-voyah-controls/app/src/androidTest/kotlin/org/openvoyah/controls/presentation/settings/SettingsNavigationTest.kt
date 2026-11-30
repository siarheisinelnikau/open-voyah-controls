package org.openvoyah.controls.presentation.settings

import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.Rect
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import android.test.InstrumentationTestCase
import android.view.MotionEvent
import android.view.accessibility.AccessibilityNodeInfo
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.height
import androidx.compose.material3.Text
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.lifecycle.ViewModelProvider
import java.io.File
import java.util.Locale
import org.openvoyah.controls.BuildConfig
import org.openvoyah.controls.MainActivity
import org.openvoyah.controls.R
import org.openvoyah.controls.UiText
import org.openvoyah.controls.presentation.navigation.ControlsNavigation
import org.openvoyah.controls.presentation.navigation.ControlsNavigationViewModel
import org.openvoyah.controls.presentation.navigation.ControlsRoute
import org.openvoyah.controls.presentation.theme.CockpitDetail
import org.openvoyah.controls.presentation.theme.CockpitSwitch
import org.openvoyah.controls.presentation.theme.CockpitChoice
import org.openvoyah.controls.presentation.theme.CockpitIcon
import org.openvoyah.controls.presentation.theme.CockpitSection
import org.openvoyah.controls.presentation.theme.ControlsTheme
import org.openvoyah.controls.presentation.voice.VoiceCatalogLink

/**
 * Real Compose rendering on an isolated emulator. The catalog walkthrough also runs in a compact viewport.
 */
class SettingsNavigationTest : InstrumentationTestCase() {
    private val app get() = instrumentation.targetContext
    private var activity: MainActivity? = null
    private var savedLanguage: String? = null
    private var savedRecent: Map<String, *>? = null
    private var savedStartupCheck: Boolean? = null

    override fun setUp() {
        super.setUp()
        check(BuildConfig.DEBUG && Build.HARDWARE in setOf("ranchu", "goldfish") && Build.PRODUCT.startsWith("sdk_"))
        savedLanguage = app.getSharedPreferences("ui", 0).getString("language", null)
        UiText.language("en")
        // Recent changes from earlier tests would push the section tiles below the fold.
        val recent = app.getSharedPreferences(RecentSettings.STORE, 0)
        savedRecent = recent.all
        check(recent.edit().clear().commit())
        val updates = app.getSharedPreferences("updates", 0)
        savedStartupCheck = updates.all["check_on_startup"] as? Boolean
        check(updates.edit().putBoolean("check_on_startup", false).commit())
    }

    override fun tearDown() {
        try {
            check(app.getSharedPreferences(RecentSettings.STORE, 0).edit().clear().apply {
                savedRecent.orEmpty().forEach { (key, value) -> if (value is String) putString(key, value) }
            }.commit())
            check(app.getSharedPreferences("ui", 0).edit().apply {
                savedLanguage?.let { putString("language", it) } ?: remove("language")
            }.commit())
            check(app.getSharedPreferences("updates", 0).edit().apply {
                savedStartupCheck?.let { putBoolean("check_on_startup", it) } ?: remove("check_on_startup")
            }.commit())
            activity?.let { current -> instrumentation.runOnMainSync { current.finish() } }
            instrumentation.waitForIdleSync()
        } finally { super.tearDown() }
    }

    fun testASectionIsOnePageAndASearchFocusScrollsToAGroup() {
        var focus by mutableStateOf<String?>(null)
        val touched = mutableListOf<String>()
        val parts = listOf("A", "B", "C", "D", "E").map { key ->
            SettingsPart(key, "Part $key", CockpitIcon.SETTINGS) {
                CockpitSection("Part $key", CockpitIcon.SETTINGS) {
                    Text("Content of $key")
                    Spacer(Modifier.height(240.dp))
                }
            }
        }
        show {
            ControlsTheme {
                SettingsSectionPage("Section", "Fixture", {}, parts, focus) { synchronized(touched) { touched += it } }
            }
        }
        // No tabs: the groups follow one another on the same page.
        await("the first group") { text("Content of A") != null }
        assertNull("The last group starts below the fold", text("Content of E"))

        instrumentation.runOnMainSync { focus = "E" }
        await("the group a search result opens") { text("Content of E") != null }

        val target = bounds(checkNotNull(text("Content of E")))
        tap(target.centerX().toFloat(), target.centerY().toFloat())
        await("the touched group is reported") { synchronized(touched) { touched.lastOrNull() == "E" } }
    }

    fun testShortSettingsShareARowAndLongContentTakesTheWidth() {
        var checked by mutableStateOf(false)
        val note = "A hint long enough to need the whole width of the card, ".repeat(4).trim()
        show {
            ControlsTheme {
                CockpitDetail("Grid", null, {}) {
                    CockpitSection("Fixture", CockpitIcon.SETTINGS) {
                        CockpitSwitch("One", checked) { checked = it }
                        CockpitSwitch("Two", checked) { checked = it }
                        CockpitChoice("Three", "Short") {}
                        Text(note)
                        CockpitSwitch("Four", checked) { checked = it }
                    }
                }
            }
        }
        await("the grid") { text("One") != null && text("Four") != null }
        val one = bounds(checkNotNull(text("One")))
        val two = bounds(checkNotNull(text("Two")))
        val three = bounds(checkNotNull(text("Three")))
        val hint = bounds(checkNotNull(text(note)))
        val four = bounds(checkNotNull(text("Four")))
        assertTrue("Short settings share the first row", kotlin.math.abs(one.centerY() - two.centerY()) < 8 &&
            kotlin.math.abs(one.centerY() - three.centerY()) < 30)
        assertTrue("They stand side by side", one.left < two.left && two.left < three.left)
        assertTrue("The long hint starts a row of its own", hint.top > one.bottom)
        assertTrue("A setting after the hint goes below it", four.top > hint.top)
    }

    /** Scrolls the page a step at a time until [value] is on screen. */
    private fun scrollUntil(value: String) {
        repeat(12) {
            if (text(value) != null) return
            val viewport = nodes().firstOrNull { it.isScrollable }?.let(::bounds) ?: return@repeat
            val x = viewport.exactCenterX()
            val y = viewport.top + viewport.height() * .8f
            val distance = viewport.height() * .4f
            // A short drag, so it cannot skip a complete row.
            val start = SystemClock.uptimeMillis()
            instrumentation.sendPointerSync(MotionEvent.obtain(start, start, MotionEvent.ACTION_DOWN, x, y, 0))
            for (step in 1..10) {
                instrumentation.sendPointerSync(MotionEvent.obtain(start, start + step * 16L, MotionEvent.ACTION_MOVE, x,
                    y - step * distance / 10, 0))
            }
            instrumentation.sendPointerSync(MotionEvent.obtain(start, start + 400, MotionEvent.ACTION_UP, x, y - distance, 0))
            instrumentation.waitForIdleSync()
            SystemClock.sleep(250)
        }
        await("$value on screen") { text(value) != null }
    }

    private fun bounds(node: AccessibilityNodeInfo): Rect = Rect().also(node::getBoundsInScreen)

    private fun tap(x: Float, y: Float) {
        val time = SystemClock.uptimeMillis()
        instrumentation.sendPointerSync(MotionEvent.obtain(time, time, MotionEvent.ACTION_DOWN, x, y, 0))
        instrumentation.sendPointerSync(MotionEvent.obtain(time, time + 50, MotionEvent.ACTION_UP, x, y, 0))
    }

    fun testSearchFindsASettingAndOpensItsSectionAtItsPart() {
        var opened: Pair<ControlsRoute, String?>? = null
        show {
            ControlsTheme {
                CockpitDetail(UiText.get(R.string.cockpit_settings), null, {}) {
                    SettingsHub(SettingsSearchCapabilities()) { route, part -> opened = route to part }
                }
            }
        }
        await("the sections") { text(UiText.get(R.string.settings_section_home)) != null }
        scrollUntil(UiText.get(R.string.settings_section_system))
        val result = UiText.get(R.string.voice_duck_calls)
        setSearch("ducking calls", result)
        await("the search result") { text(result) != null && text(UiText.get(R.string.settings_section_home)) == null }
        click(result)
        await("the opened part") { opened != null }
        assertEquals(ControlsRoute.SOUND to SettingsPartId.SOUND_DUCKING.name, opened)
    }

    fun testASectionTileOpensItsRouteAndBackReturnsToSettings() {
        val launched = instrumentation.startActivitySync(ControlsNavigation.intent(app, ControlsRoute.SETTINGS)) as MainActivity
        activity = launched
        val navigation = ViewModelProvider(launched)[ControlsNavigationViewModel::class.java]
        await("Settings") { navigation.state.value.route == ControlsRoute.SETTINGS && text(UiText.get(R.string.settings_section_home)) != null }
        scrollUntil(UiText.get(R.string.settings_section_sound))
        click(UiText.get(R.string.settings_section_sound))
        await("Sound and media") { navigation.state.value.route == ControlsRoute.SOUND }
        await("its first group") { text(UiText.get(R.string.settings_startup_volume_title)) != null }
        assertEquals(listOf(ControlsRoute.APPS, ControlsRoute.SETTINGS, ControlsRoute.SOUND), navigation.state.value.stack)

        instrumentation.runOnMainSync { navigation.open(ControlsRoute.APPEARANCE, SettingsPartId.APPEARANCE_TEXT.name) }
        await("Appearance at Text") {
            navigation.state.value.route == ControlsRoute.APPEARANCE && text(UiText.get(R.string.appearance_text_size)) != null
        }
        instrumentation.runOnMainSync { navigation.back() }
        await("back to Sound and media") { navigation.state.value.route == ControlsRoute.SOUND }
        assertNull(navigation.state.value.focus)
    }

    fun testApolloSearchFindsTheVehicleAssistanceGroupInBothLanguages() {
        for (language in listOf("en", "ru")) {
            val configuration = Configuration(app.resources.configuration).apply { setLocale(Locale.forLanguageTag(language)) }
            val resources = app.createConfigurationContext(configuration).resources
            val result = searchSettings("Apollo", resources::getString).single()
            assertEquals(ControlsRoute.VEHICLE, result.route)
            assertEquals(SettingsPartId.VEHICLE_ASSISTANCE, result.part)
        }
    }

    fun testCatalogSurfacesAndContextualNavigationCommands() {
        val navigation = launchSettings()
        val cluster = UiText.get(R.string.settings_section_driver)
        val home = UiText.get(R.string.settings_section_home)
        await("top-level cluster and home tiles") { text(cluster) != null && text(home) != null }
        val homeBounds = bounds(checkNotNull(text(home)))
        val clusterBounds = bounds(checkNotNull(text(cluster)))
        val stacked = clusterBounds.top > homeBounds.bottom
        val sideBySide = clusterBounds.left > homeBounds.right &&
            kotlin.math.abs(clusterBounds.top - homeBounds.top) < 8
        assertTrue("Catalog entries form a row or a column", stacked || sideBySide)
        val widthDp = checkNotNull(activity).resources.configuration.screenWidthDp
        if (widthDp <= 600) assertTrue("Compact viewport uses one column", stacked)
        if (widthDp >= 1100) assertTrue("Wide viewport uses two columns", sideBySide)
        capture("settings-overview")

        val navbar = UiText.get(R.string.settings_section_nav_bar)
        scrollUntil(navbar)
        click(navbar)
        await("factory nav bar selectors") {
            navigation.state.value.route == ControlsRoute.NAV_BAR && text(UiText.get(R.string.ui_69)) != null
        }
        capture("settings-nav-bar")
        click(UiText.get(R.string.cockpit_back))

        val dock = UiText.get(R.string.settings_section_dock)
        await("Settings behind the nav bar") { navigation.state.value.route == ControlsRoute.SETTINGS }
        scrollUntil(dock)
        click(dock)
        await("Controls dock switches") {
            navigation.state.value.route == ControlsRoute.QUICK_ACTIONS && text(UiText.get(R.string.quick_actions_enabled)) != null
        }
        val dockArea = UiText.get(R.string.quick_actions_area)
        val dockSwitch = UiText.get(R.string.quick_actions_enabled)
        val dockWasEnabled = text(dockArea) != null
        if (!dockWasEnabled) click(dockSwitch)
        try {
            await("dock arrangement and shortcut controls") { text(dockArea) != null }
            capture("settings-dock")
        } finally {
            if (!dockWasEnabled) click(dockSwitch)
        }
        click(UiText.get(R.string.cockpit_back))

        await("Settings behind the dock") { navigation.state.value.route == ControlsRoute.SETTINGS }
        val compactGuidance = UiText.get(R.string.driver_navigation_card)
        setSearch(compactGuidance)
        click(compactGuidance)
        await("instrument cluster opened at navigation from search") {
            navigation.state.value.route == ControlsRoute.DRIVER_DISPLAY &&
                navigation.state.value.focus == SettingsPartId.DRIVER_NAVIGATION.name && text(compactGuidance) != null
        }
        val related = UiText.get(R.string.voice_guide_group_navigation_summary)
        scrollUntil(related)
        capture("settings-instrument-cluster-navigation")
        click(related)
        val openNavigator = UiText.get(R.string.voice_effect_navigator)
        val restartNavigator = UiText.get(R.string.voice_effect_restart_navigator)
        await("both navigation commands in the existing catalog") {
            navigation.state.value.route == ControlsRoute.VOICE_CATALOG &&
                navigation.state.value.destination.catalog?.target == VoiceCatalogLink.NAVIGATION && text(openNavigator) != null &&
                text(restartNavigator) != null && text(UiText.get(R.string.voice_effect_music)) == null
        }
        capture("settings-voice-navigation")
        click(openNavigator)
        await("Navigator command details") { text(UiText.get(R.string.voice_guide_say)) != null }
        click(UiText.get(R.string.ui_172))
        click(UiText.get(R.string.cockpit_back))
        await("back to the instrument cluster at its voice link") {
            navigation.state.value.route == ControlsRoute.DRIVER_DISPLAY && text(related) != null
        }
        click(UiText.get(R.string.cockpit_back))
        await("back to the same settings search") {
            navigation.state.value.route == ControlsRoute.SETTINGS && text(compactGuidance) != null
        }
        setSearch("", home)
        click(cluster)
        await("the instrument cluster media area") {
            navigation.state.value.route == ControlsRoute.DRIVER_DISPLAY && text(UiText.get(R.string.driver_media_heading)) != null
        }
        capture("settings-instrument-cluster")
    }

    fun testSearchCanOpenTheCatalogAndAWindowCommandCanReturnDirectly() {
        val navigation = launchSettings()
        val voice = UiText.get(R.string.ui_34)
        setSearch(voice)
        click(voice)
        await("the complete voice catalog") {
            navigation.state.value.route == ControlsRoute.VOICE_CATALOG &&
                navigation.state.value.destination.catalog?.target == VoiceCatalogLink.ALL &&
                text(UiText.get(R.string.voice_guide_group_apps)) != null
        }
        click(UiText.get(R.string.cockpit_back))
        await("the query after Back") {
            navigation.state.value.route == ControlsRoute.SETTINGS && text(voice) != null
        }
        val windows = UiText.get(R.string.settings_section_windows)
        setSearch(windows)
        click(windows)
        val split = UiText.get(R.string.voice_link_split)
        await("Windows and displays") { navigation.state.value.route == ControlsRoute.WINDOWS }
        scrollUntil(split)
        click(split)
        await("the exact Split command") {
            navigation.state.value.destination.catalog?.target == VoiceCatalogLink.SPLIT &&
                text(UiText.get(R.string.voice_effect_split)) != null && text(UiText.get(R.string.voice_guide_say)) != null
        }
        click(UiText.get(R.string.cockpit_back))
        await("back to the application window controls") {
            navigation.state.value.route == ControlsRoute.WINDOWS && text(split) != null
        }
    }

    fun testTwoContextualCatalogVisitsAndSearchReturnAfterActivityRecreation() {
        val navigation = launchSettings()
        val windows = UiText.get(R.string.settings_section_windows)
        setSearch(windows)
        click(windows)
        val split = UiText.get(R.string.voice_link_split)
        await("Windows and displays") { navigation.state.value.route == ControlsRoute.WINDOWS }
        scrollUntil(split)
        click(split)
        val splitVisit = navigation.state.value.destination.key
        val splitName = UiText.get(R.string.voice_effect_split)
        await("Split command") { text(splitName) != null }
        instrumentation.runOnMainSync {
            navigation.open(ControlsRoute.VEHICLE)
            navigation.openVoiceCatalog(VoiceCatalogLink.SEATS)
        }
        val seatGroup = UiText.get(R.string.voice_guide_group_seats)
        await("seat commands in a separate visit") {
            navigation.state.value.destination.catalog?.target == VoiceCatalogLink.SEATS && text(seatGroup) != null
        }

        val old = checkNotNull(activity)
        val monitor = instrumentation.addMonitor(MainActivity::class.java.name, null, false)
        try {
            instrumentation.runOnMainSync { old.recreate() }
            val resumed = monitor.waitForActivityWithTimeout(8_000) as? MainActivity
            assertNotNull("The replacement Activity resumes", resumed)
            assertNotSame(old, resumed)
            activity = resumed
        } finally {
            instrumentation.removeMonitor(monitor)
        }
        await("seat commands after recreation") { text(seatGroup) != null }
        click(UiText.get(R.string.cockpit_back))
        await("the vehicle section") { navigation.state.value.route == ControlsRoute.VEHICLE }
        click(UiText.get(R.string.cockpit_back))
        await("original Split visit") { navigation.state.value.destination.key == splitVisit && text(splitName) != null }
        click(UiText.get(R.string.cockpit_back))
        await("Windows at its voice shortcut") {
            navigation.state.value.route == ControlsRoute.WINDOWS && text(split) != null
        }
        click(UiText.get(R.string.cockpit_back))
        await("original Windows search") { navigation.state.value.route == ControlsRoute.SETTINGS && text(windows) != null }
    }

    fun testSoundAndMediaLinksToTheMultimediaRestartBesideTheSystemReboot() {
        val launched = instrumentation.startActivitySync(ControlsNavigation.intent(app, ControlsRoute.SOUND)) as MainActivity
        activity = launched
        val navigation = ViewModelProvider(launched)[ControlsNavigationViewModel::class.java]
        val restartMedia = UiText.get(R.string.system_restart_media)
        await("Sound and media") { navigation.state.value.route == ControlsRoute.SOUND }
        // The search focus scrolls the page to the group with the link.
        instrumentation.runOnMainSync { navigation.open(ControlsRoute.SOUND, SettingsPartId.SOUND_MEDIA.name) }
        await("the link in Sound and media") { text(restartMedia) != null }
        assertNull("Sound and media holds no copy of the action", text(UiText.get(R.string.system_restart_media_hint)))
        click(restartMedia)
        await("System at About and restart") {
            navigation.state.value.route == ControlsRoute.SYSTEM &&
                navigation.state.value.focus == SettingsPartId.SYSTEM_ABOUT.name && text(restartMedia) != null
        }
        scrollUntil(UiText.get(R.string.system_reboot))
        // Both root restarts sit in one group, the multimedia one right above the system reboot.
        val media = bounds(checkNotNull(text(restartMedia)))
        val reboot = bounds(checkNotNull(text(UiText.get(R.string.system_reboot))))
        assertTrue("Restart multimedia comes right before Restart the system", media.top < reboot.top)
        assertTrue("Both actions share a column", kotlin.math.abs(media.centerX() - reboot.centerX()) < 4)
        assertNotNull(text(UiText.get(R.string.system_restart_media_hint)))
    }

    private fun show(content: @androidx.compose.runtime.Composable () -> Unit) {
        val launched = instrumentation.startActivitySync(ControlsNavigation.intent(app, ControlsRoute.SETTINGS)) as MainActivity
        activity = launched
        instrumentation.runOnMainSync { launched.setContent { content() } }
        instrumentation.waitForIdleSync()
    }

    private fun launchSettings(): ControlsNavigationViewModel {
        val launched = instrumentation.startActivitySync(ControlsNavigation.intent(app, ControlsRoute.SETTINGS)) as MainActivity
        activity = launched
        return ViewModelProvider(launched)[ControlsNavigationViewModel::class.java]
    }

    private fun setSearch(query: String, expected: String = query) {
        val args = Bundle().apply { putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, query) }
        await("search to show $expected") {
            if (text(expected) != null) return@await true
            val field = nodes().firstOrNull { it.isEditable && it.isVisibleToUser }
            if (field != null) {
                field.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)
            } else {
                nodes().firstOrNull { node -> node.actionList.any { it.id == AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD } }
                    ?.performAction(AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD)
            }
            false
        }
    }

    private fun capture(screen: String) {
        // The screen's accessible controls can arrive before its finite entrance fade finishes.
        SystemClock.sleep(450)
        instrumentation.waitForIdleSync()
        val output = File(app.filesDir, "settings-layout").apply { check(isDirectory || mkdirs()) }
        val bitmap = checkNotNull(instrumentation.uiAutomation.takeScreenshot())
        File(output, "$screen-${bitmap.width}.png").outputStream().use {
            check(bitmap.compress(Bitmap.CompressFormat.PNG, 100, it))
        }
        bitmap.recycle()
    }

    private fun click(value: String) {
        await("actionable $value") {
            val target = control(value) ?: return@await false
            target.isEnabled && target.isVisibleToUser && target.performAction(AccessibilityNodeInfo.ACTION_CLICK)
        }
        instrumentation.waitForIdleSync()
    }

    private fun control(value: String): AccessibilityNodeInfo? {
        var node = text(value)
        var depth = 0
        while (node != null && depth++ < 16) {
            if (!node.refresh()) return null
            if (node.isClickable || node.actionList.any { it.id == AccessibilityNodeInfo.ACTION_CLICK }) return node
            node = node.parent
        }
        return null
    }

    private fun text(value: String): AccessibilityNodeInfo? =
        nodes().firstOrNull { it.refresh() && it.isVisibleToUser && !it.isEditable && it.text?.toString() == value }

    private fun nodes(): Sequence<AccessibilityNodeInfo> {
        fun walk(node: AccessibilityNodeInfo): Sequence<AccessibilityNodeInfo> = sequence {
            yield(node)
            for (index in 0 until node.childCount) node.getChild(index)?.let { yieldAll(walk(it)) }
        }
        val root = instrumentation.uiAutomation.rootInActiveWindow ?: return emptySequence()
        return if (root.refresh()) walk(root) else emptySequence()
    }

    private fun await(description: String, ready: () -> Boolean) {
        val deadline = SystemClock.uptimeMillis() + 8_000
        while (SystemClock.uptimeMillis() < deadline) {
            if (ready()) return
            SystemClock.sleep(50)
        }
        val seen = nodes().take(80).joinToString("\n") { "text=${it.text} selected=${it.isSelected} enabled=${it.isEnabled}" }
        throw junit.framework.AssertionFailedError("Settings did not reach $description\n$seen")
    }
}
