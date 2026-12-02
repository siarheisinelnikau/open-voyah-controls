package org.openvoyah.controls.platform.voice

import android.content.Context
import android.media.AudioAttributes
import android.media.MediaPlayer
import androidx.annotation.RawRes
import java.io.File
import java.io.IOException
import kotlin.coroutines.resume
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import org.openvoyah.controls.R
import org.openvoyah.controls.core.voice.VoiceAudioOptions
import org.openvoyah.controls.core.voice.VoiceAudioOptions.ReadyCueStyle
import org.openvoyah.controls.diagnostics.ControlsLog

internal suspend fun playReadyVoiceCue(
    context: Context, options: VoiceAudioOptions, prepared: File?, customPrompt: Boolean,
    hasForeground: () -> Boolean,
): ReadyCueStyle? {
    if (!options.readyCue() || options.readyCueGain() <= 0f) return null
    if (options.readyCueStyle() == ReadyCueStyle.SPOKEN && prepared != null) {
        val playbackLimit = if (customPrompt) 5_000L else 1_500L
        val played = playCue(options.readyCueGain(), AudioAttributes.CONTENT_TYPE_SPEECH, playbackLimit, hasForeground) {
            it.setDataSource(prepared.absolutePath)
        }
        if (played) return ReadyCueStyle.SPOKEN
    }
    return if (playVoiceCue(context, R.raw.voice_ready, options.readyCueGain(), hasForeground)) ReadyCueStyle.TONE else null
}

/** Render the optional phrase without playing it. The caller owns the returned file. */
internal suspend fun prepareReadyVoiceCue(
    context: Context, speech: OfflineVoiceFeedback, voiceName: String, readyPrompt: String,
): File? = withContext(Dispatchers.IO) {
    val file = try { File.createTempFile("ready-", ".wav", context.cacheDir) }
    catch (_: IOException) { return@withContext null }
    // Engine binding can take longer at boot. No foreground request waits for synthesis.
    val prepared = try {
        withTimeoutOrNull(8_000L) { speech.synthesizeReadyPrompt(file, voiceName, readyPrompt) } == true
    } catch (failure: Exception) {
        file.delete()
        throw failure
    }
    if (prepared && file.length() > 0) file else { file.delete(); null }
}

/** The caller waits for the local cue and releases playback before moving to its next audio stage. */
internal suspend fun playVoiceCue(context: Context, @RawRes sound: Int, volume: Float, hasForeground: () -> Boolean): Boolean =
    playCue(volume, AudioAttributes.CONTENT_TYPE_SONIFICATION, 500L, hasForeground) { player ->
        val resource = context.resources.openRawResourceFd(sound) ?: throw IOException("Cue has no local file descriptor")
        resource.use { player.setDataSource(it.fileDescriptor, it.startOffset, it.length) }
    }

private suspend fun playCue(
    volume: Float, contentType: Int, timeoutMs: Long, hasForeground: () -> Boolean, setSource: (MediaPlayer) -> Unit,
): Boolean = withContext(Dispatchers.Main.immediate) {
    if (volume <= 0f || !hasForeground()) return@withContext false
    var player: MediaPlayer? = null
    var started = false
    val completed = try {
        withTimeoutOrNull(timeoutMs) {
            suspendCancellableCoroutine<Boolean> { wait ->
                fun complete(success: Boolean) { if (wait.isActive) wait.resume(success) }
                try {
                    val cue = MediaPlayer().also { player = it }
                    cue.setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_ASSISTANT)
                        .setContentType(contentType).build())
                    setSource(cue)
                    cue.setOnErrorListener { _, what, extra ->
                        ControlsLog.info("voice_cue", "outcome", "player_error", "what", what, "extra", extra)
                        complete(false)
                        true
                    }
                    cue.setOnCompletionListener { complete(true) }
                    cue.setOnPreparedListener { prepared ->
                        if (wait.isActive && hasForeground()) {
                            try {
                                prepared.setVolume(volume, volume)
                                prepared.start()
                                started = true
                            } catch (_: RuntimeException) { complete(false) }
                        } else complete(false)
                    }
                    cue.prepareAsync()
                } catch (failure: IOException) {
                    ControlsLog.info("voice_cue", "outcome", "source_unavailable", "error", failure)
                    complete(false)
                } catch (failure: RuntimeException) {
                    ControlsLog.info("voice_cue", "outcome", "player_unavailable", "error", failure)
                    complete(false)
                }
            }
        }
    } finally {
        try { player?.release() }
        catch (failure: RuntimeException) { ControlsLog.info("voice_cue", "outcome", "release_failed", "error", failure) }
    }
    if (completed == null) ControlsLog.info("voice_cue", "outcome", "timed_out", "limit_ms", timeoutMs)
    // Leave a short silent gap for the acoustic tail after Android closes the output.
    if (started) delay(45L)
    completed == true
}
