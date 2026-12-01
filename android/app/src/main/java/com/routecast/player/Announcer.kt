package com.routecast.player

import android.content.Context
import android.speech.tts.TextToSpeech
import java.util.Locale

/** Speaks the stop name in English, then Malayalam when the TV has a Malayalam voice. */
class Announcer(context: Context) : TextToSpeech.OnInitListener {
    private val tts = TextToSpeech(context.applicationContext, this)
    @Volatile private var ready = false
    private val malayalam = Locale("ml", "IN")

    override fun onInit(status: Int) { ready = status == TextToSpeech.SUCCESS }

    fun status(): String = when {
        !ready -> "no-voice"
        tts.isLanguageAvailable(malayalam) >= TextToSpeech.LANG_AVAILABLE -> "en+ml"
        else -> "en-only"
    }

    fun say(english: String, malayalam: String) {
        if (!ready) return
        try {
            tts.setSpeechRate(0.92f)
            if (english.isNotBlank()) {
                tts.setLanguage(Locale("en", "IN"))
                tts.speak(english, TextToSpeech.QUEUE_FLUSH, null, "en")
            }
            if (malayalam.isNotBlank() && tts.isLanguageAvailable(this.malayalam) >= TextToSpeech.LANG_AVAILABLE) {
                tts.playSilentUtterance(350, TextToSpeech.QUEUE_ADD, "gap")
                tts.setLanguage(this.malayalam)
                tts.speak(malayalam, TextToSpeech.QUEUE_ADD, null, "ml")
            }
        } catch (_: Exception) {}
    }

    fun shutdown() { try { tts.shutdown() } catch (_: Exception) {} }
}
