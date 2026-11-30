package org.openvoyah.controls.domain.voice

import org.junit.Assert.assertEquals
import org.junit.Test
import org.openvoyah.controls.core.VoiceCatalog
import org.openvoyah.controls.core.voice.TranscriptMatcher

class VoiceTranscriptPolicyTest {
    private val catalog = VoiceCatalog(checkNotNull(VoiceCatalog::class.java.getResourceAsStream("/voice-catalog.tsv")))
    private val customPhrase = "не буди пассажира"
    private val matcher = TranscriptMatcher(catalog.grammar() + customPhrase)
    private val russian = VoiceTranscriptPolicy("ru", catalog, setOf(customPhrase))

    @Test fun russianNegativeDoesNotBecomeAnOppositeCommandOrAnOnlineRequest() {
        val negative = "не выключай вентиляцию сиденья водителя"
        assertEquals("выключи вентиляцию сиденья водителя", matcher.match(negative))
        for (text in listOf(negative, "Пожалуйста, НЕ—выключай вентиляцию сиденья водителя.")) {
            assertEquals(SpeechEvent.Unmatched(text), russian.resolve(text, text, true, true, matcher))
            assertEquals(SpeechEvent.Unmatched(text), russian.resolve(text, text, true, true))
        }
    }

    @Test fun exactRussianCatalogAndCustomCommandsStillTakePriority() {
        val catalogPhrase = "Не нравится!"
        assertEquals("DisLike", catalog.match(catalogPhrase).id())
        for (text in listOf(catalogPhrase, "Не буди пассажира.")) {
            assertEquals(SpeechEvent.Recognized(text), russian.resolve(text, text, true, true, matcher))
            assertEquals(SpeechEvent.Recognized(text), russian.resolve(text, text, true, true))
            assertEquals(SpeechEvent.Unmatched(text), russian.resolve(text, text, false, true, matcher))
        }
        val sequence = "не выключай музыку потом следующий трек"
        assertEquals(SpeechEvent.Recognized(sequence), russian.resolve(sequence, sequence, true, true, matcher))
    }

    @Test fun wordsContainingNeAndNonRussianRecognitionKeepNormalFallback() {
        for (text in listOf("сделай небольшую паузу", "нет, останови музыку")) {
            assertEquals(SpeechEvent.Natural(text), russian.resolve(text, text, true, true))
        }
        val fuzzy = "следущий трек"
        assertEquals(SpeechEvent.Recognized("следующий трек"), russian.resolve(fuzzy, fuzzy, true, false, matcher))
        val unknown = "песня не та"
        for (language in listOf("en", "kk")) {
            val policy = VoiceTranscriptPolicy(language, catalog)
            assertEquals(SpeechEvent.Natural(unknown), policy.resolve(unknown, unknown, true, true))
        }
    }
}
