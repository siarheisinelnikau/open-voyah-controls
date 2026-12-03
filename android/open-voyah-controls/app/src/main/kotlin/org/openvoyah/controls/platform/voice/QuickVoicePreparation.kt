package org.openvoyah.controls.platform.voice

import android.content.Context
import java.io.File
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import org.openvoyah.controls.core.VoiceCatalog
import org.openvoyah.controls.core.voice.VoiceAudioOptions
import org.openvoyah.controls.core.voice.VoiceAudioOptions.ReadyCueStyle
import org.openvoyah.controls.data.routines.RoutinePreferences
import org.openvoyah.controls.data.settings.VoiceSettings
import org.openvoyah.controls.diagnostics.ControlsLog
import org.openvoyah.controls.domain.routines.NamedRoutine
import org.openvoyah.controls.domain.voice.VoiceSequence
import org.openvoyah.controls.domain.voice.VoiceTranscriptPolicy

/** The popup and model warm-up use the same snapshot of the command vocabulary. */
internal object QuickVoicePreparation {
    data class Snapshot(val audio: VoiceAudioOptions, val configuration: Result<Configuration>)

    class Configuration(
        val catalog: VoiceCatalog,
        val language: String,
        val duckMedia: Boolean,
        val spokenFeedback: Boolean,
        val offlineVoice: String,
        val readyPrompt: String,
        val routines: Map<String, NamedRoutine>,
    ) {
        val transcripts = VoiceTranscriptPolicy(language, catalog, routines.keys)
        val phrases = catalog.grammar() + routines.keys + VoiceSequence(language) { false }.separators
        val recognition = speechGrammar(phrases)
        val earlyPhrases = transcripts.earlyPhrases(phrases)
    }

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    @Volatile private var cache: Cache? = null

    @JvmStatic fun start(context: Context) {
        val app = context.applicationContext
        prepareRecorder(app)
        SpeechModels.warmUp(app, "startup")
    }

    fun prepareRecorder(context: Context) {
        scope.launch {
            try { OfflineVoiceInput.warmRecorder(context) }
            catch (cancelled: CancellationException) { throw cancelled }
            catch (failure: Exception) { ControlsLog.warn("voice_recorder_prepare", failure) }
        }
    }

    suspend fun current(context: Context): Snapshot = withContext(Dispatchers.IO) { of(context).latest() }

    fun ready(): Snapshot? = cache?.ready()

    fun readySound(context: Context, config: Configuration): File? = of(context).readySound(config)

    @Synchronized private fun of(context: Context): Cache = cache ?: Cache(context.applicationContext).also { cache = it }

    private data class Revision(val voice: Map<String, *>, val routines: String?)
    private data class Cue(val language: String, val voice: String, val prompt: String)

    private class Cache(private val app: Context) {
        private val settings = VoiceSettings(app)
        private val routines = RoutinePreferences(app)
        private var entry: Pair<Revision, Deferred<Snapshot>>? = null
        private val cueLock = Mutex()
        @Volatile private var cue: Pair<Cue, File?>? = null

        // Retaining the unsubscribe callback keeps the weak SharedPreferences listener registered for this process.
        @Suppress("unused")
        private val stopWatching = settings.observeChanges { SpeechModels.warmUp(app, "settings") }

        init {
            scope.launch { routines.observe().drop(1).collect { SpeechModels.warmUp(app, "routines") } }
        }

        suspend fun latest(): Snapshot {
            while (true) {
                val source = current()
                val snapshot = source.await()
                if (current() === source) return snapshot
            }
        }

        private fun revision() = Revision(settings.captureRevision(), routines.captureRevision())

        @OptIn(ExperimentalCoroutinesApi::class)
        @Synchronized fun ready(): Snapshot? {
            val (cachedRevision, snapshot) = entry ?: return null
            return if (snapshot.isCompleted && !snapshot.isCancelled && cachedRevision == revision()) snapshot.getCompleted() else null
        }

        @Synchronized fun current(): Deferred<Snapshot> {
            val revision = revision()
            entry?.takeIf { it.first == revision }?.let { return it.second }
            val snapshot = scope.async { load() }
            entry = revision to snapshot
            scope.launch {
                try { prepareCue(snapshot) }
                catch (cancelled: CancellationException) { throw cancelled }
                catch (failure: Exception) { ControlsLog.warn("voice_ready_prepare", failure) }
            }
            return snapshot
        }

        private fun load(): Snapshot {
            val audio = settings.audioOptions()
            return Snapshot(audio, runCatching {
                val language = settings.language()
                val catalog = settings.withContacts()
                val custom = runCatching { routines.voiceRoutines() }.getOrDefault(emptyMap())
                    .filterKeys { catalog.match(it) == null }
                Configuration(catalog, language, settings.mediaDuck().listening, settings.option("spokenFeedback"),
                    settings.offlineVoice(language), settings.readyPrompt(language), custom)
            })
        }

        private suspend fun prepareCue(source: Deferred<Snapshot>) = cueLock.withLock {
            val snapshot = source.await()
            if (current() !== source) return@withLock
            val config = snapshot.configuration.getOrNull()
            val want = config?.cue()?.takeIf {
                snapshot.audio.readyCue() && snapshot.audio.readyCueGain() > 0f &&
                    snapshot.audio.readyCueStyle() == ReadyCueStyle.SPOKEN
            }
            if (cue?.first == want) return@withLock
            val file = want?.let {
                withContext(Dispatchers.Main.immediate) {
                    OfflineVoiceFeedback(app, it.language).use { speech ->
                        prepareReadyVoiceCue(app, speech, it.voice, it.prompt)
                    }
                }
            }
            if (current() !== source) {
                file?.delete()
                return@withLock
            }
            val old = cue
            cue = want?.let { it to file }
            old?.second?.delete()
        }

        fun readySound(config: Configuration): File? = cue?.takeIf { it.first == config.cue() }?.second

        private fun Configuration.cue() = Cue(language, offlineVoice, readyPrompt)
    }
}
