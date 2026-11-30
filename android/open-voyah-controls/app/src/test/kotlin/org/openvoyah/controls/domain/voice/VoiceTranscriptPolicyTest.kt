package org.openvoyah.controls.domain.voice

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.openvoyah.controls.core.VoiceCatalog
import org.openvoyah.controls.core.voice.SpokenValueCommands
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

    @Test fun onlyExactCompletePhrasesQualifyForTheShortPause() {
        val grammar = catalog.grammar() + setOf(customPhrase, "и", "потом", "[unk]", "неизвестная фраза")
        val early = russian.earlyPhrases(grammar)
        assertTrue("пауза" in early)
        assertTrue(customPhrase in early)
        assertTrue("не нравится" in early)
        for (phrase in listOf("открой люк", "лицо", "и", "потом", "[unk]", "неизвестная фраза",
            "паза", "не выключай вентиляцию сиденья водителя", "пауза потом следующий трек")) {
            assertFalse(phrase, phrase in early)
        }
    }

    @Test fun aLongerRoutineCanExtendAnyCatalogOrCustomPhrase() {
        val routines = setOf("пауза и вечерний режим", "спокойный режим", "спокойный режим пассажира")
        val policy = VoiceTranscriptPolicy("ru", catalog, routines)
        val early = policy.earlyPhrases(catalog.grammar() + routines)
        assertFalse("пауза" in early)
        assertTrue("пауза и вечерний режим" in early)
        assertFalse("спокойный режим" in early)
        assertTrue("спокойный режим пассажира" in early)
    }

    @Test fun spokenNumbersKeepTimeForTheRestOfTheValueInEveryLanguage() {
        val examples = mapOf(
            "ru" to Triple("/voice-catalog.tsv", "громкость двадцать", "громкость двадцать пять процентов"),
            "en" to Triple("/voice-catalog-en.tsv", "volume twenty", "volume twenty five percent"),
            "kk" to Triple("/voice-catalog-kk.tsv", "дыбыс деңгейі жиырма", "дыбыс деңгейі жиырма бес пайыз"),
        )
        for ((language, example) in examples) {
            val (path, prefix, complete) = example
            val speech = VoiceCatalog(checkNotNull(VoiceCatalog::class.java.getResourceAsStream(path)),
                SpokenValueCommands.commands(language))
            val grammar = speech.grammar()
            val early = VoiceTranscriptPolicy(language, speech).earlyPhrases(grammar)
            assertTrue("$language uses $prefix", prefix in grammar)
            assertFalse("$language must allow extra words after $prefix", prefix in early)
            assertTrue("$language can end early after $complete", complete in early)
        }
    }
}
