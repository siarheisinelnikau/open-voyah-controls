package org.openvoyah.controls.domain.voice

import org.openvoyah.controls.core.VoiceCatalog
import org.openvoyah.controls.core.voice.TranscriptMatcher

/** Resolves a completed free transcript after the speech engine has established its confidence. */
internal class VoiceTranscriptPolicy(
    private val language: String = "",
    private val catalog: VoiceCatalog? = null,
    private val customPhrases: Set<String> = emptySet(),
) {
    private val sequence = catalog?.let { available ->
        VoiceSequence(language) { phrase -> available.match(phrase) != null || phrase in customPhrases }
    }

    /** Exact single commands that cannot start a longer phrase in the active grammar. */
    fun earlyPhrases(grammar: Set<String>): Set<String> {
        if (catalog == null && customPhrases.isEmpty()) return emptySet()
        val phrases = grammar.mapTo(HashSet(), VoiceCatalog::normalize)
        val prefixes = buildSet {
            for (phrase in phrases) {
                var next = phrase.indexOf(' ')
                while (next >= 0) {
                    add(phrase.substring(0, next))
                    next = phrase.indexOf(' ', next + 1)
                }
            }
        }
        return phrases.filterTo(HashSet()) {
            it.isNotEmpty() && it !in prefixes && (catalog?.match(it) != null || it in customPhrases)
        }
    }

    fun resolve(
        text: String?,
        heard: String,
        completed: Boolean,
        natural: Boolean,
        matcher: TranscriptMatcher? = null,
    ): SpeechEvent {
        if (!completed || text == null) return SpeechEvent.Unmatched(heard)
        val phrase = VoiceCatalog.normalize(text)
        val command = catalog?.match(phrase)
        // Russian «не» at a word boundary can change the action. Preserve explicit commands and exact sequence
        // segments, then keep an unmatched negative transcript out of fuzzy matching and online interpretation.
        val negative = language == "ru" && russianNegativeParticle.containsMatchIn(text)
        if (phrase in customPhrases || (negative && command != null) || sequence?.split(text) != null)
            return SpeechEvent.Recognized(text)
        if (negative || (command == null && sequence?.hasSeparator(text) == true)) return SpeechEvent.Unmatched(heard)
        val matched = matcher?.match(text)
        if (matched != null && VoiceCatalog.normalize(matched) !in customPhrases) return SpeechEvent.Recognized(matched)
        if (natural && text.length <= 160 && text.count { it == ' ' } <= 13) return SpeechEvent.Natural(text)
        return SpeechEvent.Unmatched(heard)
    }

    private companion object {
        val russianNegativeParticle = Regex(
            """(?<![\p{L}\p{M}\p{N}_])не(?![\p{L}\p{M}\p{N}_])""",
            RegexOption.IGNORE_CASE,
        )
    }
}
