package org.openvoyah.controls.presentation.navigation

import androidx.lifecycle.SavedStateHandle
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.openvoyah.controls.domain.settings.AppPalette
import org.openvoyah.controls.presentation.voice.VoiceCatalogLink

/** The arrival counter tells the host which page is new; only such a page plays its cascade. */
class NavigationArrivalTest {
    private val navigation = ControlsNavigationViewModel(SavedStateHandle())
    private val arrival get() = navigation.state.value.arrival.number

    @Test fun everyOpenedPageIsANewArrivalAndReturningIsNot() {
        val start = arrival
        navigation.open(ControlsRoute.SETTINGS)
        assertEquals(start + 1, arrival)
        navigation.open(ControlsRoute.VOICE)
        assertEquals(start + 2, arrival)

        navigation.back()
        assertEquals(ControlsRoute.SETTINGS, navigation.state.value.route)
        assertEquals(RouteDirection.BACK, navigation.state.value.direction)
        // The counter still moves so a later forward step is distinct; the direction keeps the cascade off.
        assertTrue(arrival > start + 2)
    }

    @Test fun anExternalEntryToTheSamePageArrivesAgain() {
        navigation.enter(ControlsRoute.SETTINGS)
        val first = arrival
        navigation.enter(ControlsRoute.SETTINGS)
        assertEquals(first + 1, arrival)
        assertEquals(RouteDirection.REPLACE, navigation.state.value.direction)
    }

    @Test fun theCounterDoesNotMakeEqualPagesDiffer() {
        navigation.enter(ControlsRoute.UPDATES)
        val shown = navigation.state.value
        assertEquals(listOf(ControlsRoute.APPS, ControlsRoute.UPDATES), shown.stack)
        assertEquals(RouteDirection.REPLACE, shown.direction)
        assertEquals(shown, shown.copy(arrival = RouteArrival(shown.arrival.number + 7)))
    }

    @Test fun contextualCatalogVisitsKeepSeparateTargetsAfterSavingAndReturning() {
        val saved = SavedStateHandle()
        val model = ControlsNavigationViewModel(saved)
        model.open(ControlsRoute.SETTINGS)
        model.open(ControlsRoute.WINDOWS, "WINDOWS_APPS")
        model.openVoiceCatalog(VoiceCatalogLink.SPLIT)
        val split = model.state.value.destination
        model.open(ControlsRoute.VEHICLE)
        model.openVoiceCatalog(VoiceCatalogLink.SEATS)
        val seats = model.state.value.destination
        assertTrue(split.key != seats.key)

        val restored = ControlsNavigationViewModel(saved)
        assertEquals(seats, restored.state.value.destination)
        restored.back()
        assertEquals(ControlsRoute.VEHICLE, restored.state.value.route)
        restored.back()
        assertEquals(split, restored.state.value.destination)
        assertEquals(VoiceCatalogLink.SPLIT, restored.state.value.destination.catalog?.target)
        restored.back()
        assertEquals(ControlsRoute.WINDOWS, restored.state.value.route)
        restored.open(ControlsRoute.VOICE_CATALOG)
        assertEquals(VoiceCatalogLink.ALL, restored.state.value.destination.catalog?.target)
        assertTrue(restored.state.value.destination.key !in setOf(split.key, seats.key))
    }

    @Test fun oldSavedContextStillOpensTheTargetInsteadOfTheFullCatalog() {
        val saved = SavedStateHandle(mapOf(
            "routes" to arrayListOf("APPS", "DRIVER_DISPLAY", "VOICE_CATALOG"),
            "voiceCatalogFocus" to VoiceCatalogLink.NAVIGATION.name,
        ))
        val restored = ControlsNavigationViewModel(saved)
        assertEquals(VoiceCatalogLink.NAVIGATION, restored.state.value.destination.catalog?.target)
        restored.back()
        assertEquals(ControlsRoute.DRIVER_DISPLAY, restored.state.value.route)
    }

    @Test fun changesWithinAPageDoNotCountAsArrivals() {
        navigation.open(ControlsRoute.SETTINGS)
        val shown = arrival
        navigation.runRoutine(null, null, AppPalette.DAY)
        assertEquals(AppPalette.DAY, navigation.state.value.temporaryPalette)
        navigation.clearTemporaryPalette()
        navigation.open(ControlsRoute.SETTINGS)
        assertEquals(shown, arrival)
    }
}
