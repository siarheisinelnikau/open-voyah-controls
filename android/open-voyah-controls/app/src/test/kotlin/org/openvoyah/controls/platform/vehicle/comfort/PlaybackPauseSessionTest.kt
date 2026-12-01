package org.openvoyah.controls.platform.vehicle.comfort

import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class PlaybackPauseSessionTest {
    @Test fun anUnconfirmedDoorPauseLeavesTheNextDoorPauseEligible() {
        val session = PlaybackPauseSession<String>()
        session.recordDoorPause(requested = true, confirmed = null)
        session.recordDoorPause(requested = true, confirmed = "new player")

        assertEquals("new player", session.takeForWake())
        assertNull(session.takeForWake())
    }

    @Test fun anUnconfirmedDoorPauseLeavesTheSleepPauseEligible() = runBlocking {
        val session = PlaybackPauseSession<String>()
        session.recordDoorPause(requested = true, confirmed = null)
        session.sleep(remainsPaused = { error("There is no pause to verify") }) { "sleep player" }

        assertEquals("sleep player", session.takeForWake())
    }

    @Test fun sleepKeepsAStillPausedPlaybackReceiptForOneWake() = runBlocking {
        val session = PlaybackPauseSession<String>()
        session.recordDoorPause(requested = true, confirmed = "door player")
        session.recordDoorPause(requested = false, confirmed = null)
        session.sleep(remainsPaused = { it == "door player" }) { error("Playback is already paused") }

        assertEquals("door player", session.takeForWake())
        assertNull(session.takeForWake())
    }

    @Test fun sleepDiscardsAStaleReceiptUnlessTheNewPauseIsConfirmed() = runBlocking {
        val session = PlaybackPauseSession<String>()
        session.recordDoorPause(requested = true, confirmed = "door player")
        session.sleep(remainsPaused = { false }) { null }

        assertNull(session.takeForWake())
    }
}
