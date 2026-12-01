package org.openvoyah.controls.platform.audio

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Test
import org.openvoyah.controls.domain.audio.DuckRecord
import org.openvoyah.controls.domain.audio.DuckSettings
import org.openvoyah.controls.domain.audio.DuckStore
import org.openvoyah.controls.domain.audio.DuckTrigger
import org.openvoyah.controls.domain.audio.MediaDuckMachine

class MediaDuckRampTest {
    @Test fun anEndedTriggerRestoresAfterMoreThanOneFailedRead() {
        val audio = TestAudio()
        audio.readable = false
        audio.restore()
        assertFalse(DuckTrigger.DOOR in audio.machine.triggers)
        assertEquals(1_000L, audio.runNext())
        assertEquals(2_000L, audio.runNext())
        assertEquals(emptyList<Int>(), audio.writes)

        audio.readable = true
        assertEquals(4_000L, audio.runNext())
        audio.drain()
        assertEquals(listOf(6, 10), audio.writes)
        assertFalse(audio.machine.ducked)
    }

    @Test fun aFadeStepRetriesAfterAnAudioWriteFailure() {
        val audio = TestAudio()
        audio.restore()
        audio.writable = false
        assertEquals(60L, audio.runNext())
        assertEquals(listOf(6), audio.writes)
        assertEquals(1_000L, audio.runNext())

        audio.writable = true
        assertEquals(2_000L, audio.runNext())
        assertEquals(listOf(6, 10), audio.writes)
        assertFalse(audio.machine.ducked)
    }

    @Test fun aManualChangeDuringAnOutageWinsWhenVolumeReturns() {
        val audio = TestAudio()
        audio.readable = false
        audio.restore()
        audio.level = 8
        audio.readable = true
        audio.drain()

        assertEquals(8, audio.level)
        assertEquals(emptyList<Int>(), audio.writes)
        assertFalse(audio.machine.ducked)
    }

    @Test fun aNewFadeInvalidatesAlreadyScheduledRestoreSteps() {
        val audio = TestAudio()
        audio.restore()
        val target = checkNotNull(audio.machine.start(DuckTrigger.CALL, audio.level, 0, DuckSettings.DEFAULT))
        audio.ramp.start(target, steps = 2, interval = 35L)
        audio.drain()

        assertEquals(listOf(6, 4, 2), audio.writes)
        assertEquals(setOf(DuckTrigger.CALL), audio.machine.triggers)
    }

    @Test fun aVolumeCommandCanRevokeOwnershipWhileTheVolumeIsUnreadable() {
        val audio = TestAudio()
        audio.readable = false
        audio.restore()
        audio.ramp.cancel()
        assertNull(audio.machine.command(relative = true, current = null))
        audio.readable = true
        audio.drain()

        assertEquals(emptyList<Int>(), audio.writes)
        assertFalse(audio.machine.ducked)
    }

    private class TestAudio {
        private val store = object : DuckStore {
            private var record: DuckRecord? = null
            override fun load() = record
            override fun save(record: DuckRecord) { this.record = record }
            override fun clear() { record = null }
        }
        private val scheduled = ArrayDeque<Pair<Long, () -> Unit>>()
        var readable = true
        var writable = true
        val writes = mutableListOf<Int>()
        val machine = MediaDuckMachine(store)
        var level = checkNotNull(machine.start(DuckTrigger.DOOR, 10, 0, DuckSettings.DEFAULT))
            .also(machine::applied)
        val ramp = MediaDuckRamp(machine, volume = { level.takeIf { readable } }, set = { value ->
            if (!writable) false else {
                level = value
                writes += value
                true
            }
        }, schedule = { delay, task -> scheduled.addLast(delay to task) },
            onOwnerChange = {})

        fun restore() {
            val target = checkNotNull(machine.stop(DuckTrigger.DOOR, level.takeIf { readable }))
            ramp.start(target, steps = 2, interval = 60L)
        }

        fun runNext(): Long {
            val (delay, task) = scheduled.removeFirst()
            task()
            return delay
        }

        fun drain() {
            repeat(10) {
                if (scheduled.isEmpty()) return
                runNext()
            }
            error("Audio work did not settle")
        }
    }
}
