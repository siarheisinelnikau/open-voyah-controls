package org.openvoyah.controls.platform.weather

import android.app.job.JobInfo
import android.app.job.JobParameters
import android.app.job.JobScheduler
import android.app.job.JobService
import android.content.ComponentName
import android.content.Context
import android.os.Handler
import org.openvoyah.controls.data.frida.FridaBridge
import org.openvoyah.controls.data.settings.SettingsStore
import org.openvoyah.controls.data.weather.HomeWeatherPreferences
import org.openvoyah.controls.data.weather.HomeWeatherSource
import org.openvoyah.controls.data.weather.HomeWeatherUnavailable
import org.openvoyah.controls.diagnostics.ControlsLog
import org.openvoyah.controls.domain.weather.HomeWeather

/**
 * Refreshes the home screen weather every 30 minutes while the setting is on. Both jobs wait for a network, so a
 * refresh missed while offline runs as soon as the car is connected again.
 */
object HomeWeatherJobs {
    const val PERIODIC = 17031
    const val NOW = 17032

    internal val runs = HomeWeatherRuns()

    private fun component(context: Context) = ComponentName(context, HomeWeatherJobService::class.java)
    private fun scheduler(context: Context) = context.getSystemService(JobScheduler::class.java)
    internal fun enabled(context: Context): Boolean =
        try { SettingsStore(context).load().weatherCard } catch (_: RuntimeException) { false }

    /**
     * Puts the jobs back after anything that dropped them: called on every process start and from the boot and
     * app-update broadcasts. Android drops a package's jobs when it is reinstalled, and a fresh install or a cleared
     * job store has none. Fetches at once when the last published reading is due for a refresh.
     */
    @JvmStatic @JvmOverloads fun ensure(context: Context, now: Long = System.currentTimeMillis()) {
        if (!enabled(context)) return
        val scheduler = scheduler(context)
        if (scheduler.getPendingJob(PERIODIC) == null) schedulePeriodic(context)
        if (HomeWeather.needsRefresh(HomeWeatherPreferences(context).publishedAt, now) && scheduler.getPendingJob(NOW) == null) {
            refreshNow(context)
        }
    }

    /** Starts the periodic refresh and fetches at once. */
    fun schedule(context: Context) {
        schedulePeriodic(context)
        refreshNow(context)
    }

    private fun schedulePeriodic(context: Context) {
        val periodic = JobInfo.Builder(PERIODIC, component(context))
            .setPeriodic(HomeWeather.REFRESH_MS)
            .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
            .setPersisted(true)
            .build()
        if (scheduler(context).schedule(periodic) != JobScheduler.RESULT_SUCCESS) {
            ControlsLog.error("home_weather_job", "outcome", "schedule_failed")
        }
    }

    /** One fetch; a later call replaces a pending one, so typing a city fetches once after the last change. */
    fun refreshNow(context: Context, delayMs: Long = 0) {
        runs.invalidate()
        val job = JobInfo.Builder(NOW, component(context))
            .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
            .setMinimumLatency(delayMs)
            .setBackoffCriteria(60_000, JobInfo.BACKOFF_POLICY_EXPONENTIAL)
            .build()
        scheduler(context).schedule(job)
    }

    fun cancel(context: Context) {
        runs.invalidate()
        scheduler(context).cancel(PERIODIC)
        scheduler(context).cancel(NOW)
    }
}

class HomeWeatherJobService : JobService() {
    private val completion by lazy { Handler(mainLooper) }
    private val runs = HomeWeatherJobs.runs

    override fun onStartJob(params: JobParameters): Boolean {
        val app = applicationContext
        if (!HomeWeatherJobs.enabled(app)) {
            HomeWeatherJobs.cancel(app)
            return false
        }
        val preferences = HomeWeatherPreferences(app)
        val run = HomeWeatherRuns.Run(params.jobId, preferences.city) {
            refresh(app, params, preferences, it)
        }
        runs.start(run)?.worker?.interrupt()
        run.worker.start()
        return true
    }

    private fun refresh(app: Context, params: JobParameters, preferences: HomeWeatherPreferences, run: HomeWeatherRuns.Run) {
        fun isCurrent() = runs.canPublish(run, HomeWeatherJobs.enabled(app), preferences.city)

        var retry = false
        var publishedAt: Long? = null
        try {
            val source = HomeWeatherSource(app)
            val reading = source.read(city = run.city)
            if (isCurrent() && FridaBridge(app).publishHomeWeather(source.payload(reading)) { isCurrent() }) {
                publishedAt = reading.fetchedAt
            } else if (isCurrent()) {
                // The agents are not running yet (just after boot or an update): try again shortly.
                retry = true
                ControlsLog.info("home_weather", "outcome", "agents_not_ready")
            }
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
        } catch (unavailable: HomeWeatherUnavailable) {
            // Nothing to retry until the location, the city or the forecast changes.
            if (isCurrent()) ControlsLog.warn("home_weather", unavailable, "outcome", unavailable.reason)
        } catch (failure: Exception) {
            if (isCurrent()) {
                retry = true
                ControlsLog.warn("home_weather", failure, "outcome", "failed")
            }
        }
        completion.post {
            // JobService stops and completions share the main thread. A stopped run must not finish its replacement.
            val current = isCurrent()
            if (runs.finish(run)) {
                if (current) publishedAt?.let { time ->
                    preferences.publishedAt = time
                    ControlsLog.info("home_weather", "outcome", "published")
                }
                jobFinished(params, current && retry)
            }
        }
    }

    override fun onStopJob(params: JobParameters): Boolean {
        val run = runs.stop(params.jobId) ?: return false
        run.worker.interrupt()
        return HomeWeatherJobs.enabled(applicationContext)
    }
}

/** Both job IDs have independent lifetimes, but only the latest requested reading may reach the launcher. */
internal class HomeWeatherRuns {
    class Run(val jobId: Int, val city: String, work: (Run) -> Unit) {
        val worker = Thread({ work(this) }, "home-weather-$jobId")
    }

    private val active = mutableMapOf<Int, Run>()
    private var latest: Run? = null

    @Synchronized fun start(run: Run): Run? {
        latest = run
        return active.put(run.jobId, run)
    }

    @Synchronized fun stop(jobId: Int): Run? = active.remove(jobId)?.also { run ->
        if (latest === run) latest = null
    }

    @Synchronized fun invalidate() { latest = null }

    @Synchronized fun canPublish(run: Run, enabled: Boolean, city: String): Boolean =
        latest === run && enabled && run.city == city

    @Synchronized fun finish(run: Run): Boolean {
        if (active[run.jobId] !== run) return false
        stop(run.jobId)
        return true
    }
}

