package org.openvoyah.controls.platform.weather

import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

class HomeWeatherRunsTest {
    private val runs = HomeWeatherRuns()

    @Test fun stoppingPeriodicDoesNotStopImmediateRefresh() {
        val periodic = run(HomeWeatherJobs.PERIODIC)
        val immediate = run(HomeWeatherJobs.NOW)
        assertNull(runs.start(periodic))
        assertNull(runs.start(immediate))

        assertSame(periodic, runs.stop(HomeWeatherJobs.PERIODIC))
        assertFalse(runs.finish(periodic))
        assertFalse(runs.canPublish(periodic, enabled = true, city = periodic.city))
        assertTrue(runs.canPublish(immediate, enabled = true, city = immediate.city))
        assertTrue(runs.finish(immediate))
    }

    @Test fun stoppingNewestDoesNotMakeAnOlderReadingCurrentAgain() {
        val periodic = run(HomeWeatherJobs.PERIODIC)
        val immediate = run(HomeWeatherJobs.NOW)
        runs.start(periodic)
        runs.start(immediate)

        assertSame(immediate, runs.stop(HomeWeatherJobs.NOW))
        assertFalse(runs.canPublish(periodic, enabled = true, city = periodic.city))
        assertTrue(runs.finish(periodic))
        assertFalse(runs.finish(immediate))
    }

    @Test fun replacedJobCannotFinishItsReplacement() {
        val old = run(HomeWeatherJobs.NOW)
        val replacement = run(HomeWeatherJobs.NOW, city = "Almaty")
        runs.start(old)

        assertSame(old, runs.start(replacement))
        assertFalse(runs.finish(old))
        assertFalse(runs.canPublish(old, enabled = true, city = old.city))
        assertTrue(runs.canPublish(replacement, enabled = true, city = replacement.city))
        assertTrue(runs.finish(replacement))
        assertFalse(runs.canPublish(replacement, enabled = true, city = replacement.city))
    }

    @Test fun checksCurrentSettingsEvenBeforeTheSchedulerStopsTheJob() {
        val reading = run(HomeWeatherJobs.NOW)
        runs.start(reading)

        assertTrue(runs.canPublish(reading, enabled = true, city = reading.city))
        assertFalse(runs.canPublish(reading, enabled = false, city = reading.city))
        assertFalse(runs.canPublish(reading, enabled = true, city = "Almaty"))
    }

    @Test fun invalidatedReadingCannotPublishAfterReturningToItsCityOrReenablingTheCard() {
        val old = run(HomeWeatherJobs.PERIODIC)
        runs.start(old)
        runs.invalidate()

        assertFalse(runs.canPublish(old, enabled = true, city = old.city))
        assertTrue(runs.finish(old))

        val fresh = run(HomeWeatherJobs.NOW)
        runs.start(fresh)
        assertTrue(runs.canPublish(fresh, enabled = true, city = fresh.city))
    }

    private fun run(jobId: Int, city: String = "Minsk") = HomeWeatherRuns.Run(jobId, city) {}
}
