package org.openvoyah.controls.platform.voice

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.MediaRecorder
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import java.io.IOException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.selects.onTimeout
import kotlinx.coroutines.selects.select
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import org.json.JSONObject
import org.openvoyah.controls.R
import org.openvoyah.controls.UiText
import org.openvoyah.controls.core.VoiceCatalog
import org.openvoyah.controls.core.voice.VoiceAudioOptions.ListeningWindow
import org.openvoyah.controls.diagnostics.ControlsLog
import org.openvoyah.controls.domain.audio.DuckTrigger
import org.openvoyah.controls.platform.audio.MediaDuck
import org.openvoyah.controls.data.settings.VoiceSettings
import org.openvoyah.controls.domain.voice.SpeechEngine
import org.openvoyah.controls.domain.voice.SpeechEvent
import org.openvoyah.controls.domain.voice.VoiceInput
import org.openvoyah.controls.domain.voice.VoiceOutcome
import org.openvoyah.controls.domain.voice.VoiceTranscriptPolicy

/** Capture and model preparation can run together, with one microphone session and one native decoder at a time. */
internal class OfflineVoiceInput(
    context: Context,
    private val duckMedia: Boolean,
    private val naturalPhrases: Boolean = false,
    private val readyCue: (suspend () -> Unit)? = null,
    private val endCue: (suspend () -> Unit)? = null,
    private val listeningWindow: ListeningWindow = ListeningWindow.FOUR_SECONDS,
    /** Null uses the engine selected in Recognition, adjusted for the device and language. */
    private val engine: SpeechEngine? = null,
    private val transcripts: VoiceTranscriptPolicy = VoiceTranscriptPolicy(),
    private val prepared: QuickVoicePreparation.Configuration? = null,
) : VoiceInput {
    private val context = context.applicationContext
    private val main = Handler(Looper.getMainLooper())
    private val sampleLimit = listeningWindow.maxSamples(SAMPLE_RATE)

    override fun listen(language: String, grammar: Set<String>): Flow<SpeechEvent> = flow {
        var stage = "microphone_lock"
        try {
            val requestedAt = SystemClock.elapsedRealtime()
            val result = microphoneLock.withLock {
                capture(SpeechModels.of(context), language, grammar, requestedAt, { stage = it }) { fallback ->
                    emit(SpeechEvent.Listening(UiText.get(
                        if (fallback) R.string.voice_listening_fallback else R.string.voice_listening_action)))
                }
            }
            emit(result)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (failure: Exception) {
            // The popup shows the text; only this entry says which capture step failed.
            ControlsLog.warn("voice_capture", failure, "stage", stage)
            emit(error(failure))
        } catch (failure: LinkageError) {
            ControlsLog.warn("voice_capture", failure, "stage", stage)
            emit(error(failure))
        } finally {
            QuickVoicePreparation.prepareRecorder(context)
        }
    }.flowOn(Dispatchers.IO)

    override suspend fun repair(language: String) = withContext(Dispatchers.IO) {
        SpeechModels.repair(context, language)
    }

    private suspend fun capture(
        speech: PreparedSpeech<LoadedSpeechModel, SpeechDecoder>,
        language: String,
        grammar: Set<String>,
        requestedAt: Long,
        stage: (String) -> Unit,
        listening: suspend (fallback: Boolean) -> Unit,
    ): SpeechEvent {
        stage("permission")
        if (context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            throw IOException(UiText.get(R.string.ui_138))
        }
        val captureContext = currentCoroutineContext()
        val replay = ShortArray(sampleLimit)
        val focusLost = CompletableDeferred<Unit>()
        val manager = if (duckMedia) context.getSystemService(AudioManager::class.java) else null
        stage("recorder_init")
        val preparedRecorder = idleRecorder
        idleRecorder = null
        val initialRecorder = preparedRecorder ?: openRecorder()
        var activeAudio: AudioRecord? = initialRecorder
        var focus: AudioFocusRequest? = null
        var ducking = false
        var released = false
        fun releaseAudio(keep: Boolean = false) {
            if (released) return
            released = true
            val active = activeAudio
            try {
                if (active?.recordingState == AudioRecord.RECORDSTATE_RECORDING) active.stop()
                if (keep && active?.state == AudioRecord.STATE_INITIALIZED &&
                    active.recordingState == AudioRecord.RECORDSTATE_STOPPED) idleRecorder = active
            } finally {
                try {
                    if (idleRecorder !== active) active?.release()
                } finally {
                    try {
                        focus?.let { manager?.abandonAudioFocusRequest(it) }
                    } finally {
                        if (ducking) MediaDuck.end(context, DuckTrigger.LISTENING)
                    }
                }
            }
        }
        try {
            captureContext.ensureActive()
            stage("ready_cue")
            if (duckMedia && manager != null) focus = requestFocus(manager, focusLost)
            if (duckMedia) {
                MediaDuck.begin(context, DuckTrigger.LISTENING)
                ducking = true
            }
            if (readyCue != null && !focusLost.isCompleted) coroutineScope {
                val cue = launch { readyCue.invoke() }
                select<Unit> {
                    focusLost.onAwait { cue.cancel() }
                    cue.onJoin { }
                }
            }
            captureContext.ensureActive()
            if (focusLost.isCompleted) return interrupted()
            stage("start_recording")
            val audio = if (startRecording(initialRecorder)) initialRecorder else {
                if (preparedRecorder == null) throw IOException(UiText.get(R.string.ui_142))
                // Audio routing or the audio service can change while the vehicle sleeps.
                activeAudio = null
                initialRecorder.release()
                val replacement = openRecorder().also { activeAudio = it }
                if (focusLost.isCompleted) return interrupted()
                captureContext.ensureActive()
                if (!startRecording(replacement)) throw IOException(UiText.get(R.string.ui_142))
                replacement
            }
            val started = SystemClock.elapsedRealtime()
            listening(false)
            ControlsLog.info("voice_capture_ready", "elapsed_ms", started - requestedAt, "recorder",
                if (audio === preparedRecorder) "reused" else "new")

            return coroutineScope {
                val decoderReady = CompletableDeferred<Unit>()
                val buffered = async { bufferWhilePreparing(audio, replay, started, decoderReady, focusLost) }
                stage("decoder")
                // Startup or a settings change may already be preparing the decoder. Keep recording while it finishes.
                if (prepared != null) SpeechModels.awaitPreparation()
                speech.lock.withLock {
                    if (focusLost.isCompleted) {
                        buffered.await()
                        return@withLock interrupted()
                    }
                    val (decoder, fallback) = prepareDecoder(speech, language, grammar)
                    decoderReady.complete(Unit)
                    val initialSamples = buffered.await()
                    if (focusLost.isCompleted) return@withLock interrupted()
                    if (fallback) listening(true)
                    stage("read")
                    val captured = read(audio, decoder, focusLost, replay, started, initialSamples)
                    // Restore the media level before a voice command can change it.
                    releaseAudio(keep = true)
                    stage("transcript")
                    val cue = endCue.takeUnless { focusLost.isCompleted }
                    alongsideCue(cue) { decoder.finish(captured, replay, naturalPhrases, transcripts) }
                }
            }
        } finally {
            releaseAudio()
        }
    }

    private suspend fun prepareDecoder(
        speech: PreparedSpeech<LoadedSpeechModel, SpeechDecoder>, language: String, grammar: Set<String>,
    ): Pair<SpeechDecoder, Boolean> {
        val captureContext = currentCoroutineContext()
        val engine = engine ?: SpeechModels.engineFor(VoiceSettings(context), language)
        if (prepared != null) {
            val decoder = speech.reuse(SpeechModels.key(engine, language), prepared.recognition)
                ?: throw SpeechModels.unavailable(context, engine, language)
            captureContext.ensureActive()
            decoder.reset(prepared.earlyPhrases)
            return decoder to false
        }
        val recognition = speechGrammar(grammar)
        val (ready, fallback) = withVoskFallback(engine, { candidate ->
            speech.prepare(SpeechModels.key(candidate, language), recognition, "test_capture") { captureContext.isActive }
        }, SpeechModels::recordFailure)
        captureContext.ensureActive()
        val decoder = checkNotNull(ready.recognizer)
        decoder.reset(transcripts.earlyPhrases(grammar))
        return decoder to fallback
    }

    /** Keep the first syllables in memory even when startup or a model change still holds the decoder lock. */
    @OptIn(ExperimentalCoroutinesApi::class)
    private suspend fun bufferWhilePreparing(
        audio: AudioRecord, replay: ShortArray, started: Long,
        decoderReady: CompletableDeferred<Unit>, focusLost: CompletableDeferred<Unit>,
    ): Int {
        var recorded = 0
        val deadline = started + listeningWindow.millis() + ListeningWindow.EXTENSION_SECONDS * 1000L
        val captureContext = currentCoroutineContext()
        while (!decoderReady.isCompleted && !focusLost.isCompleted && recorded < replay.size &&
            SystemClock.elapsedRealtime() < deadline) {
            captureContext.ensureActive()
            val count = readSamples(audio, replay, recorded, minOf(READ_SAMPLES, replay.size - recorded))
            recorded += count
            if (count == 0) select<Unit> {
                decoderReady.onAwait { }
                focusLost.onAwait { }
                onTimeout(20) { }
            }
        }
        if (!decoderReady.isCompleted || focusLost.isCompleted) audio.stop()
        return recorded
    }

    private fun requestFocus(manager: AudioManager, focusLost: CompletableDeferred<Unit>): AudioFocusRequest? {
        val request = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK)
            .setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_ASSISTANT)
                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
            .setOnAudioFocusChangeListener({ change ->
                if (change == AudioManager.AUDIOFOCUS_LOSS || change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT ||
                    change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK) {
                    focusLost.complete(Unit)
                }
            }, main).build()
        return request.takeIf { manager.requestAudioFocus(it) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED }
    }

    private suspend fun read(
        audio: AudioRecord,
        decoder: SpeechDecoder,
        focusLost: CompletableDeferred<Unit>,
        replay: ShortArray,
        started: Long,
        initialSamples: Int,
    ): Captured {
        var recorded = 0
        val samples = ShortArray(READ_SAMPLES)
        val captureContext = currentCoroutineContext()
        // A phrase still in progress when the window ends keeps the microphone open until it ends, within the extension.
        while (!focusLost.isCompleted && recorded < sampleLimit) {
            captureContext.ensureActive()
            val buffered = recorded < initialSamples
            val elapsed = if (buffered) recorded * 1000L / SAMPLE_RATE else SystemClock.elapsedRealtime() - started
            if (!listeningWindow.keepListening(elapsed) { decoder.speaking() }) break
            val count = if (buffered) {
                minOf(samples.size, initialSamples - recorded).also {
                    replay.copyInto(samples, startIndex = recorded, endIndex = recorded + it)
                }
            } else {
                readSamples(audio, samples, 0, minOf(samples.size, sampleLimit - recorded)).also {
                    samples.copyInto(replay, recorded, endIndex = it)
                }
            }
            if (count == 0) {
                delay(20)
                continue
            }
            recorded += count
            val ended = decoder.accept(samples, count, replay, recorded)
            if (ended != null) {
                if (focusLost.isCompleted) break
                return ended
            }
        }
        if (focusLost.isCompleted) return Captured(interrupted())
        return decoder.cutOff(recorded)
    }

    private fun readSamples(audio: AudioRecord, samples: ShortArray, offset: Int, count: Int): Int {
        val read = audio.read(samples, offset, count, AudioRecord.READ_NON_BLOCKING)
        if (read < 0) throw IOException(UiText.get(R.string.ui_144) + read)
        return read
    }

    private fun error(failure: Throwable) = SpeechEvent.Failed(
        UiText.get(R.string.ui_146) + failure.message.orEmpty() + UiText.get(R.string.ui_147)
    )

    companion object {
        private val microphoneLock = Mutex()
        private const val SAMPLE_RATE = SpeechModels.SAMPLE_RATE
        private const val READ_SAMPLES = 1600
        // Retain audio arriving during a short, synchronous Zipformer probe.
        private const val RECORD_BUFFER_BYTES = SAMPLE_RATE * Short.SIZE_BYTES
        // The microphone lock owns this recorder. It receives no audio until a foreground request starts it.
        private var idleRecorder: AudioRecord? = null

        suspend fun warmRecorder(context: Context) = microphoneLock.withLock {
            if (idleRecorder == null && context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) ==
                PackageManager.PERMISSION_GRANTED) {
                val started = SystemClock.elapsedRealtime()
                idleRecorder = openRecorder()
                ControlsLog.info("voice_recorder_prepare", "outcome", "ready", "elapsed_ms",
                    SystemClock.elapsedRealtime() - started)
            }
        }

        private fun openRecorder(): AudioRecord {
            val size = AudioRecord.getMinBufferSize(SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
            if (size <= 0) throw IOException(UiText.get(R.string.ui_140))
            val audio = AudioRecord(MediaRecorder.AudioSource.VOICE_RECOGNITION, SAMPLE_RATE,
                AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, maxOf(size, RECORD_BUFFER_BYTES))
            if (audio.state == AudioRecord.STATE_INITIALIZED) return audio
            audio.release()
            throw IOException(UiText.get(R.string.ui_141))
        }

        private fun startRecording(audio: AudioRecord): Boolean {
            try { audio.startRecording() }
            catch (_: IllegalStateException) { return false }
            return audio.recordingState == AudioRecord.RECORDSTATE_RECORDING
        }
    }
}

/**
 * Decodes the phrase while the end sound plays instead of after it. The result is returned once both are done, so
 * spoken feedback still follows the end sound, and the command waits for the longer of the two, not their sum.
 */
internal suspend fun <T> alongsideCue(cue: (suspend () -> Unit)?, work: suspend () -> T): T {
    if (cue == null) return work()
    return coroutineScope {
        val playing = launch { cue() }
        val result = work()
        playing.join()
        currentCoroutineContext().ensureActive()
        result
    }
}

private fun interrupted() = SpeechEvent.Failed(UiText.get(R.string.voice_audio_interrupted), VoiceOutcome.AUDIO_INTERRUPTED)

/** The words of a free pass for display, without unknown-word markers, or null when nothing was heard. */
internal fun heardText(json: String): String? {
    val words = JSONObject(json).optString("text").split(' ').filter { it.isNotBlank() && it != "[unk]" }
    return words.joinToString(" ").take(MAX_HEARD_CHARACTERS).trim().takeUnless { VoiceCatalog.isBlank(it) }
}

internal const val MAX_HEARD_CHARACTERS = 120

internal fun decodeEndpoint(json: String, minConfidence: Double = 0.65): SpeechEvent {
    val result = JSONObject(json)
    val text = result.optString("text")
    if (VoiceCatalog.isBlank(text)) return noSpeech()
    val words = result.optJSONArray("result")
    val confident = words != null && words.length() > 0 && (0 until words.length()).all { index ->
        val score = words.optJSONObject(index)?.optDouble("conf") ?: Double.NaN
        score.isFinite() && score >= minConfidence
    }
    if ("[unk]" in text || !confident) return unrecognized()
    return SpeechEvent.Recognized(text)
}
