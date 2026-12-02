package org.openvoyah.controls

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Bundle
import android.os.SystemClock
import android.view.Gravity
import android.view.ViewGroup
import android.view.WindowManager
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import org.openvoyah.controls.core.voice.VoiceAudioOptions
import org.openvoyah.controls.core.voice.VoiceAudioOptions.FeedbackStyle
import org.openvoyah.controls.domain.voice.VoiceResult
import org.openvoyah.controls.platform.display.useControlsDensity
import org.openvoyah.controls.platform.voice.OfflineVoiceFeedback
import org.openvoyah.controls.platform.voice.MicrophonePermission
import org.openvoyah.controls.platform.voice.QuickVoicePreparation
import org.openvoyah.controls.platform.voice.forRecognitionLanguage
import org.openvoyah.controls.platform.voice.playReadyVoiceCue
import org.openvoyah.controls.platform.voice.playVoiceCue
import org.openvoyah.controls.platform.voice.speechText
import org.openvoyah.controls.presentation.theme.ControlsTheme
import org.openvoyah.controls.presentation.voice.QUICK_VOICE_WIDTH_DP
import org.openvoyah.controls.presentation.voice.QuickVoicePopup
import org.openvoyah.controls.presentation.voice.VoiceViewModel
import org.openvoyah.controls.presentation.voice.VoiceViewModel.Phase

/** The OEM button opens this floating Android window on the selected display. */
class QuickVoiceActivity : ComponentActivity() {
    private var model by mutableStateOf<VoiceViewModel?>(null)
    private var startup by mutableStateOf<VoiceViewModel.State?>(null)
    private var popupOptions by mutableStateOf(VoiceAudioOptions.DEFAULTS)
    private var feedback: OfflineVoiceFeedback? = null
    private var foreground = false
    private var startPending = true
    private var permissionPending = false
    private var microphoneRecovery by mutableStateOf(false)
    private val microphonePermission by lazy { MicrophonePermission(applicationContext) }
    private val openedAt = SystemClock.uptimeMillis()
    private val permission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        permissionPending = false
        if (granted) startIfReady()
        else {
            startPending = false
            microphoneRecovery = true
            showFailure(UiText.get(R.string.quick_mic_denied))
        }
    }

    override fun attachBaseContext(newBase: Context) {
        super.attachBaseContext(newBase)
        useControlsDensity(newBase)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.setBackgroundDrawableResource(android.R.color.transparent)
        window.clearFlags(WindowManager.LayoutParams.FLAG_DIM_BEHIND)
        window.setGravity(Gravity.TOP or Gravity.CENTER_HORIZONTAL)
        window.attributes = window.attributes.apply { y = px(36) }
        setContent {
            val viewModel = model
            val state = if (viewModel == null) startup else viewModel.state.collectAsStateWithLifecycle().value
            if (state == null || state.phase == Phase.PREPARING) {
                // Keep a focusable window so Android can start the microphone before the popup shows Listening.
                Spacer(Modifier.size(1.dp))
            } else ControlsTheme {
                val recover = if (microphoneRecovery) ::openMicrophoneSettings else null
                QuickVoicePopup(state, popupOptions.showRecognizedPhrase(), recover, popupOptions.listeningWindow().millis(), ::finish)
                if (state.phase == Phase.DONE && !microphoneRecovery) {
                    LaunchedEffect(state, popupOptions) {
                        // The selected duration starts when the result reaches the window.
                        withFrameNanos { }
                        finishAfterResult(popupOptions, state.steps.size)
                    }
                }
            }
        }
        window.setLayout(minOf(px(QUICK_VOICE_WIDTH_DP), resources.displayMetrics.widthPixels - px(24)).coerceAtLeast(1),
            ViewGroup.LayoutParams.WRAP_CONTENT)
        if (savedInstanceState != null) {
            finish()
            return
        }
        lifecycleScope.launch { prepareCapture() }
    }

    private suspend fun prepareCapture() {
        try {
            val prepared = QuickVoicePreparation.current(applicationContext)
            val audio = prepared.audio
            popupOptions = audio
            val configuration = prepared.configuration.getOrThrow()
            val hasReadyCue = audio.readyCue() && audio.readyCueGain() > 0f
            val speakReplies = configuration.spokenFeedback && audio.speechGain() > 0f
            val readyCue: (suspend () -> Unit)? = if (hasReadyCue) {
                {
                    playReadyVoiceCue(applicationContext, audio, QuickVoicePreparation.readySound(applicationContext, configuration),
                        configuration.readyPrompt.isNotEmpty(), ::ownsForeground)
                }
            } else null
            val endCue = voiceCue(R.raw.voice_end, audio.endCueGain())
            val viewModel = VoiceScreenFactory.create(this, configuration, audio, readyCue, endCue, ::ownsForeground)
            if (speakReplies) {
                val recognitionContext by lazy { applicationContext.forRecognitionLanguage(configuration.language) }
                lifecycleScope.launch {
                    repeatOnLifecycle(Lifecycle.State.RESUMED) {
                        viewModel.feedback.collect { line ->
                            if (ownsForeground()) {
                                val speech = feedback ?: OfflineVoiceFeedback(applicationContext, configuration.language)
                                    .also { feedback = it }
                                speech.speak(line.speechText(recognitionContext), audio, configuration.offlineVoice)
                            }
                        }
                    }
                }
            }
            model = viewModel
            startIfReady()
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (failure: Exception) {
            showFailure(UiText.get(R.string.ui_164) + failure.message.orEmpty())
        }
    }

    private fun voiceCue(sound: Int, gain: Float): (suspend () -> Unit)? {
        if (gain <= 0f) return null
        return {
            playVoiceCue(applicationContext, sound, gain, ::ownsForeground)
        }
    }

    private fun ownsForeground() = foreground && hasWindowFocus() && !isFinishing

    private fun startIfReady() {
        val viewModel = model ?: return
        if (!startPending || !ownsForeground() || permissionPending) return
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            if (microphonePermission.requested() && !shouldShowRequestPermissionRationale(Manifest.permission.RECORD_AUDIO)) {
                startPending = false
                microphoneRecovery = true
                showFailure(UiText.get(R.string.quick_mic_denied))
                return
            }
            permissionPending = true
            microphonePermission.recordRequest()
            permission.launch(Manifest.permission.RECORD_AUDIO)
            return
        }
        startPending = false
        viewModel.listen()
    }

    private fun openMicrophoneSettings() {
        startActivity(org.openvoyah.controls.presentation.navigation.ControlsNavigation.intent(
            this, org.openvoyah.controls.presentation.navigation.ControlsRoute.VOICE))
        finish()
    }

    private fun showFailure(message: String) {
        val viewModel = model
        if (viewModel != null) viewModel.finish(VoiceResult(message, failed = true))
        else startup = VoiceViewModel.State(Phase.DONE, message, failed = true)
    }

    private suspend fun finishAfterResult(audio: VoiceAudioOptions, steps: Int = 0) {
        delay(maxOf(audio.resultDuration().millis(), steps * 1_200L))
        val grace = if (audio.feedbackStyle() == FeedbackStyle.OUTCOME) OUTCOME_GRACE_MS else SPEECH_GRACE_MS
        withTimeoutOrNull(grace) { feedback?.awaitIdle() }
        finish()
    }

    override fun onResume() {
        super.onResume()
        foreground = true
        startIfReady()
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) startIfReady()
        else if (!startPending && !permissionPending && !microphoneRecovery) {
            model?.close()
            feedback?.stop()
            finish()
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        // Some head units deliver the same physical press through two callbacks.
        if (!permissionPending && SystemClock.uptimeMillis() - openedAt >= 700) finish()
    }

    override fun onPause() {
        foreground = false
        feedback?.stop()
        if (!permissionPending) {
            model?.close()
            finish()
        }
        super.onPause()
    }

    override fun onDestroy() {
        model?.close()
        feedback?.close()
        super.onDestroy()
    }

    private fun px(dp: Int) = (dp * resources.displayMetrics.density).toInt()

    companion object {
        private const val SPEECH_GRACE_MS = 3_000L
        private const val OUTCOME_GRACE_MS = 5_000L

        @JvmStatic
        fun intent(context: Context): Intent =
            Intent(context, QuickVoiceActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP)
    }
}
