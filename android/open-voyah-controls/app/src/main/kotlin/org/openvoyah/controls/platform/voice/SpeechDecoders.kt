package org.openvoyah.controls.platform.voice

import com.k2fsa.sherpa.onnx.FeatureConfig
import com.k2fsa.sherpa.onnx.OfflineModelConfig
import com.k2fsa.sherpa.onnx.OfflineRecognizer
import com.k2fsa.sherpa.onnx.OfflineRecognizerConfig
import com.k2fsa.sherpa.onnx.OfflineTransducerModelConfig
import com.k2fsa.sherpa.onnx.SileroVadModelConfig
import com.k2fsa.sherpa.onnx.Vad
import com.k2fsa.sherpa.onnx.VadModelConfig
import java.io.File
import java.io.IOException
import org.json.JSONArray
import org.json.JSONObject
import org.openvoyah.controls.R
import org.openvoyah.controls.UiText
import org.openvoyah.controls.core.VoiceCatalog
import org.openvoyah.controls.core.voice.TranscriptMatcher
import org.openvoyah.controls.data.voice.BpeVocab
import org.openvoyah.controls.diagnostics.ControlsLog
import org.openvoyah.controls.domain.voice.SpeechEvent
import org.openvoyah.controls.domain.voice.VoiceOutcome
import org.openvoyah.controls.domain.voice.VoiceTranscriptPolicy
import org.vosk.Model
import org.vosk.Recognizer

/** What the microphone loop found: the event, and the replay samples a later pass may decode. */
internal data class Captured(
    val event: SpeechEvent,
    val replaySamples: Int = 0,
    val completed: Boolean = false,
    val replayStart: Int = 0,
)

/** A loaded native model of one engine and language. */
internal sealed interface LoadedSpeechModel

internal class VoskSpeechModel(val model: Model) : LoadedSpeechModel

/**
 * The engine-specific half of a capture. The microphone loop owns the recorder and releases it before delivering
 * the result. The decoder can probe an early ending while the captured audio is still available for replay.
 */
internal interface SpeechDecoder : AutoCloseable {
    /** Clean state for a new capture. */
    fun reset(earlyPhrases: Set<String> = emptySet())

    /** Samples [count] were appended to [replay], which now holds [recorded] samples. */
    fun accept(samples: ShortArray, count: Int, replay: ShortArray, recorded: Int): Captured?

    /** The listening window ended before the phrase did. */
    fun cutOff(recorded: Int): Captured

    /** True while a phrase has started and not ended; asked only after the listening window. */
    fun speaking(): Boolean

    /** Runs after the microphone is released. [natural] allows online interpretation of a completed phrase. */
    fun finish(captured: Captured, replay: ShortArray, natural: Boolean, transcripts: VoiceTranscriptPolicy): SpeechEvent
}

/** Vosk with the command grammar; a phrase that is not a confident command is replayed once without the grammar. */
internal class VoskDecoder(private val model: Model, private val recognizer: Recognizer) : SpeechDecoder {
    private var earlyPhrases = emptySet<String>()
    private var lastCandidate: String? = null
    private var nextProbe = 0
    private var shortPause = false

    override fun reset(earlyPhrases: Set<String>) {
        this.earlyPhrases = earlyPhrases
        lastCandidate = null
        nextProbe = 0
        shortPause = false
        recognizer.reset()
        recognizer.setWords(true)
        setPause(STANDARD_PAUSE)
    }

    override fun accept(samples: ShortArray, count: Int, replay: ShortArray, recorded: Int): Captured? {
        val ended = recognizer.acceptWaveForm(samples, count)
        if (ended && !shortPause) return captureEndpoint(recorded)
        if (earlyPhrases.isEmpty() || (!ended && recorded < nextProbe)) return null

        nextProbe = recorded + PARTIAL_INTERVAL
        val phrase = VoiceCatalog.normalize(partialText()).takeIf { it in earlyPhrases }
        val stable = phrase != null && phrase == lastCandidate
        lastCandidate = phrase
        if (ended && stable) {
            val final = decodeEndpoint(recognizer.result, minConfidence = EARLY_CONFIDENCE) as? SpeechEvent.Recognized
            if (final != null && VoiceCatalog.normalize(final.text) == phrase) {
                return Captured(final, completed = true)
            }
            // Reading result finalized the native stream. Replay once with the standard endpoint if it disagreed.
            reset()
            return if (recognizer.acceptWaveForm(replay, recorded)) captureEndpoint(recorded) else null
        }
        if (shortPause != stable) {
            shortPause = stable
            setPause(if (stable) EARLY_PAUSE else STANDARD_PAUSE)
        }
        return null
    }

    private fun captureEndpoint(recorded: Int): Captured {
        val result = recognizer.result
        val event = decodeEndpoint(result)
        val unclear = event is SpeechEvent.Failed && JSONObject(result).optString("text").isNotBlank()
        return Captured(event, if (unclear) recorded else 0, completed = true)
    }

    private fun partialText(): String = JSONObject(recognizer.partialResult).optString("partial")
    private fun setPause(seconds: Float) = recognizer.setEndpointerDelays(2.5f, seconds, 20f)

    override fun cutOff(recorded: Int): Captured {
        // An unfinished phrase never reaches an action; its transcript only explains the result.
        return if (partialText().isBlank()) Captured(noSpeech()) else Captured(unrecognized(), recorded)
    }

    override fun speaking(): Boolean = partialText().isNotBlank()

    override fun finish(captured: Captured, replay: ShortArray, natural: Boolean, transcripts: VoiceTranscriptPolicy): SpeechEvent {
        if (captured.replaySamples <= 0) return captured.event
        return transcribe(replay, captured.replaySamples, captured.completed, natural, transcripts) ?: captured.event
    }

    /**
     * One pass without the grammar over the captured audio. Only a completed, confident and short phrase may go on to
     * online interpretation; anything else heard is shown and never acted on.
     */
    private fun transcribe(samples: ShortArray, count: Int, complete: Boolean, natural: Boolean, transcripts: VoiceTranscriptPolicy): SpeechEvent? =
        Recognizer(model, SpeechModels.SAMPLE_RATE.toFloat()).use { free ->
            free.setWords(true)
            val result = if (free.acceptWaveForm(samples, count)) free.result else free.finalResult
            val heard = heardText(result) ?: return@use null
            val text = (decodeEndpoint(result) as? SpeechEvent.Recognized)?.text
            transcripts.resolve(text, heard, complete, natural)
        }

    override fun close() = recognizer.close()

    private companion object {
        const val STANDARD_PAUSE = 0.6f
        const val EARLY_PAUSE = 0.32f
        const val EARLY_CONFIDENCE = 0.85
        const val PARTIAL_INTERVAL = SpeechModels.SAMPLE_RATE / 10
    }
}

/** The offline Russian Zipformer with its Silero voice activity detector. */
internal class ZipformerSpeechModel private constructor(
    val recognizer: OfflineRecognizer,
    val vad: Vad,
    val earlyVad: Vad?,
) : LoadedSpeechModel, AutoCloseable {
    override fun close() {
        earlyVad?.release()
        recognizer.release()
        vad.release()
    }

    companion object {
        /** Silero windows at 16 kHz. */
        const val WINDOW = 512

        fun open(directory: File): ZipformerSpeechModel {
            fun file(name: String) = File(directory, name).also {
                if (!it.isFile) throw IOException("Bundled speech model file is missing: $name")
            }
            val vocab = File(directory, "bpe.vocab")
            if (!vocab.isFile) {
                // sherpa-onnx splits hotwords with this list; sentencepiece is not available to write it on Android.
                val partial = File(directory, "bpe.vocab.part")
                partial.writeText(BpeVocab.fromModel(file("bpe.model").readBytes()))
                if (!partial.renameTo(vocab)) throw IOException("Cannot write bpe.vocab")
            }
            val vadModel = file("silero_vad.onnx").path
            val recognizer = OfflineRecognizer(config = OfflineRecognizerConfig(
                featConfig = FeatureConfig(sampleRate = SpeechModels.SAMPLE_RATE, featureDim = 80),
                modelConfig = OfflineModelConfig(
                    transducer = OfflineTransducerModelConfig(
                        encoder = file("encoder.int8.onnx").path,
                        decoder = file("decoder.onnx").path,
                        joiner = file("joiner.int8.onnx").path,
                    ),
                    tokens = file("tokens.txt").path,
                    numThreads = 4,
                    modelingUnit = "bpe",
                    bpeVocab = vocab.path,
                ),
                // Hotwords need beam search; these values are the ones the engine comparison measured.
                decodingMethod = "modified_beam_search",
                maxActivePaths = 4,
                hotwordsScore = 1.5f,
            ))
            fun detector(minSilence: Float) = Vad(
                config = VadModelConfig(
                    sileroVadModelConfig = SileroVadModelConfig(
                        model = vadModel,
                        threshold = 0.5f,
                        minSilenceDuration = minSilence,
                        minSpeechDuration = 0.2f,
                        windowSize = WINDOW,
                        maxSpeechDuration = 20f,
                    ),
                    sampleRate = SpeechModels.SAMPLE_RATE,
                    numThreads = 1,
                ),
            )
            val vad = try {
                detector(0.5f)
            } catch (failure: Throwable) {
                recognizer.release()
                throw failure
            }
            val earlyVad = try {
                detector(0.32f)
            } catch (failure: Exception) {
                ControlsLog.warn("voice_early_endpoint", failure, "engine", "zipformer")
                null
            }
            return ZipformerSpeechModel(recognizer, vad, earlyVad)
        }
    }
}

/**
 * Probe one shorter Silero endpoint for an exact command. If that fails, the standard detector gets the whole
 * capture, including any prefix and pause. It decides when to hand the phrase to the normal transcript policy.
 */
internal class ZipformerDecoder(private val model: ZipformerSpeechModel, grammar: String) : SpeechDecoder {
    private data class Probe(val start: Int, val end: Int, val text: String)

    private val phrases = JSONArray(grammar).let { array ->
        (0 until array.length()).map(array::getString).filter { it != "[unk]" }
    }
    private val hotwords = phrases.joinToString("\n")
    private val matcher = TranscriptMatcher(phrases)
    private val window = FloatArray(ZipformerSpeechModel.WINDOW)
    private var earlyPhrases = emptySet<String>()
    private var vad = model.vad
    private var filled = 0
    private var probe: Probe? = null

    override fun reset(earlyPhrases: Set<String>) {
        this.earlyPhrases = earlyPhrases
        probe = null
        startDetector(model.earlyVad?.takeIf { earlyPhrases.isNotEmpty() } ?: model.vad)
    }

    private fun startDetector(detector: Vad) {
        vad = detector
        vad.reset()
        filled = 0
    }

    override fun accept(samples: ShortArray, count: Int, replay: ShortArray, recorded: Int): Captured? {
        val capture = feed(samples, count, recorded) ?: return null
        if (vad === model.vad) return capture
        if (recorded - capture.replayStart <= MAX_PROBE_SAMPLES) {
            // Include all the samples already read. The rest of this read may contain a continuation.
            val text = decode(capture.copy(replaySamples = recorded), replay)
            if (VoiceCatalog.normalize(text) in earlyPhrases) {
                return Captured(SpeechEvent.Recognized(text), completed = true)
            }
            probe = Probe(capture.replayStart, recorded, text)
        }
        startDetector(model.vad)
        return feed(replay, recorded, recorded)
    }

    private fun feed(samples: ShortArray, count: Int, recorded: Int): Captured? {
        for (index in 0 until count) {
            window[filled++] = samples[index] / 32768f
            if (filled == window.size) {
                vad.acceptWaveform(window)
                filled = 0
                segment(recorded, completed = true)?.let { return it }
            }
        }
        return null
    }

    override fun speaking(): Boolean = vad.isSpeechDetected()

    override fun cutOff(recorded: Int): Captured {
        vad.flush()
        return segment(recorded, completed = false) ?: Captured(noSpeech())
    }

    private fun segment(recorded: Int, completed: Boolean): Captured? {
        if (vad.empty()) return null
        val segment = vad.front()
        vad.pop()
        val start = segment.start.toInt()
        val end = (start + segment.samples.size + PAD).coerceAtMost(recorded)
        return Captured(unrecognized(), end, completed, (start - PAD).coerceAtLeast(0))
    }

    override fun finish(captured: Captured, replay: ShortArray, natural: Boolean, transcripts: VoiceTranscriptPolicy): SpeechEvent {
        if (captured.replaySamples <= captured.replayStart) return captured.event
        // The standard VAD can finish the same speech after a longer silence. Decode again only when
        // it includes speech outside the samples that the probe already heard.
        val text = probe?.takeIf {
            captured.completed && captured.replayStart == it.start && captured.replaySamples <= it.end
        }?.text ?: decode(captured, replay)
        if (text.isBlank()) return noSpeech()
        return transcripts.resolve(text, text.take(MAX_HEARD_CHARACTERS).trim(), captured.completed, natural, matcher)
    }

    private fun decode(captured: Captured, replay: ShortArray): String {
        val audio = FloatArray(captured.replaySamples - captured.replayStart) { replay[captured.replayStart + it] / 32768f }
        val stream = model.recognizer.createStream(hotwords)
        return try {
            stream.acceptWaveform(audio, SpeechModels.SAMPLE_RATE)
            model.recognizer.decode(stream)
            model.recognizer.getResult(stream).text.trim().lowercase()
        } finally {
            stream.release()
        }
    }

    override fun close() = Unit

    private companion object {
        /** 0.2 s of audio around the detected speech, as in the engine comparison. */
        const val PAD = SpeechModels.SAMPLE_RATE / 5
        const val MAX_PROBE_SAMPLES = 3 * SpeechModels.SAMPLE_RATE
    }
}

internal fun noSpeech() = SpeechEvent.Failed(UiText.get(R.string.voice_no_speech), VoiceOutcome.NO_SPEECH)
internal fun unrecognized() = SpeechEvent.Failed(UiText.get(R.string.unknown_command), VoiceOutcome.UNRECOGNIZED)
