package org.openvoyah.controls.platform.vehicle.comfort

import android.content.Context
import android.os.PowerManager
import android.os.SystemClock
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.launch
import org.openvoyah.controls.data.vehicle.comfort.PlaybackComfortPreferences
import org.openvoyah.controls.domain.audio.DuckTrigger
import org.openvoyah.controls.domain.vehicle.automation.VehicleDoor
import org.openvoyah.controls.domain.vehicle.automation.VehicleDoorState
import org.openvoyah.controls.domain.vehicle.automation.VehicleTelemetry
import org.openvoyah.controls.domain.vehicle.automation.VehicleTelemetrySession
import org.openvoyah.controls.domain.vehicle.comfort.DriverDoorPauseEdge
import org.openvoyah.controls.domain.vehicle.comfort.PlaybackComfortSettings
import org.openvoyah.controls.domain.vehicle.comfort.hasOpenDoor
import org.openvoyah.controls.platform.audio.MediaDuck
import org.openvoyah.controls.platform.media.ComfortMediaTransport
import org.openvoyah.controls.platform.vehicle.watchDeviceInteractivity

internal suspend fun observePlaybackComfort(
    app: Context,
    preferences: PlaybackComfortPreferences,
    settings: PlaybackComfortSettings,
    telemetry: StateFlow<VehicleTelemetry>,
    hasOwner: () -> Boolean,
) = coroutineScope {
    val power = app.getSystemService(PowerManager::class.java) ?: return@coroutineScope
    val interactive = MutableStateFlow<Boolean?>(null)
    fun currentSettings(): Boolean = hasOwner() && runCatching(preferences::read).getOrNull() == settings

    launch { watchDeviceInteractivity(app) { on, _ -> interactive.value = on } }
    if (settings.duckOnDoor) launch {
        var ducking = false
        try {
            combine(interactive, telemetry) { screenOn, vehicle ->
                screenOn == true && vehicle.hasOpenDoor(SystemClock.elapsedRealtimeNanos())
            }.distinctUntilChanged().collect { open ->
                if (open && power.isInteractive && currentSettings()) {
                    MediaDuck.begin(app, DuckTrigger.DOOR)
                    ducking = true
                } else if (ducking) {
                    MediaDuck.end(app, DuckTrigger.DOOR)
                    ducking = false
                }
            }
        } finally {
            if (ducking) MediaDuck.end(app, DuckTrigger.DOOR)
        }
    }
    if (!settings.pauses) return@coroutineScope

    val media = ComfortMediaTransport(app)
    val doorEdge = DriverDoorPauseEdge()
    var lastInteractive: Boolean? = null
    val pause = PlaybackPauseSession<ComfortMediaTransport.Receipt>()
    val observedDoor = if (settings.pauseOnDriverDoor) telemetry else flowOf(null)
    combine(interactive, observedDoor) { screenOn, vehicle -> screenOn to vehicle }.collect { (screenOn, vehicle) ->
        val previous = lastInteractive
        lastInteractive = screenOn
        when {
            screenOn == false -> {
                doorEdge.reset()
                if (previous == true && settings.restoreAfterSleep) {
                    pause.sleep(media::remainsPaused) {
                        media.pause { !power.isInteractive && currentSettings() }.receipt
                    }
                }
            }
            screenOn == true && previous == false -> {
                val receipt = pause.takeForWake()
                if (settings.restoreAfterSleep && receipt != null) {
                    media.resume(receipt) { power.isInteractive && currentSettings() }
                }
            }
            screenOn == true && vehicle != null && doorEdge.opened(vehicle, SystemClock.elapsedRealtimeNanos()) -> {
                val session = VehicleTelemetrySession(vehicle)
                val door = vehicle.doors[VehicleDoor.DRIVER]
                val attempt = media.pause {
                    val latest = telemetry.value
                    val now = SystemClock.elapsedRealtimeNanos()
                    power.isInteractive && currentSettings() && session.matches(latest) &&
                        door?.value == VehicleDoorState.OPEN && door == latest.doors[VehicleDoor.DRIVER] &&
                        door.isFreshFor(latest, now, maxAgeMillis = 1_500) && latest.isStationary(now)
                }
                pause.recordDoorPause(attempt.requested, attempt.receipt)
            }
        }
    }
}

/** Holds only confirmed pauses that can authorize a later resume. */
internal class PlaybackPauseSession<R : Any> {
    private var receipt: R? = null

    fun recordDoorPause(requested: Boolean, confirmed: R?) {
        if (requested) receipt = confirmed
    }

    suspend fun sleep(remainsPaused: (R) -> Boolean, requestPause: suspend () -> R?) {
        if (receipt?.let(remainsPaused) != true) receipt = requestPause()
    }

    fun takeForWake(): R? = receipt.also { receipt = null }
}
