package org.privatedao.wallet;

import android.Manifest;
import android.content.Intent;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.speech.RecognitionListener;
import android.speech.RecognizerIntent;
import android.speech.SpeechRecognizer;

import androidx.lifecycle.Lifecycle;

import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import java.util.ArrayList;
import java.util.IllformedLocaleException;
import java.util.Locale;

@CapacitorPlugin(name = "PdaoConversation", permissions = {
    @Permission(alias = "microphone", strings = { Manifest.permission.RECORD_AUDIO })
})
public final class PdaoConversation extends Plugin {
    private static final long TURN_TIMEOUT_MS = 20_000;
    private final Handler main = new Handler(Looper.getMainLooper());
    private Capture active;
    private PluginCall permissionRequest;
    private SpeechRecognizer pendingCleanup;

    private static final class Capture {
        final PluginCall call;
        final String language;
        final String mode;
        boolean permissionGranted;
        SpeechRecognizer recognizer;
        Runnable timeout;

        Capture(PluginCall call, String language, String mode) {
            this.call = call;
            this.language = language;
            this.mode = mode;
        }
    }

    @PluginMethod
    public void availability(PluginCall call) {
        main.post(() -> call.resolve(new JSObject().put("mode", availableMode())));
    }

    private String availableMode() {
        try {
            if (Build.VERSION.SDK_INT >= 31 && SpeechRecognizer.isOnDeviceRecognitionAvailable(getContext())) {
                return "on-device";
            }
            return SpeechRecognizer.isRecognitionAvailable(getContext()) ? "system" : "unavailable";
        } catch (RuntimeException error) {
            return "unavailable";
        }
    }

    @PluginMethod
    public void recognize(PluginCall call) {
        main.post(() -> {
            if (active != null || permissionRequest != null || pendingCleanup != null) {
                call.reject("A conversation input request is already active.", "busy");
                return;
            }
            if (!isResumed()) {
                call.reject("The app is not in the foreground.", "cancelled");
                return;
            }
            String language;
            try {
                Locale locale = new Locale.Builder().setLanguageTag(call.getString("language", "")).build();
                if (locale.getLanguage().isEmpty()) throw new IllformedLocaleException();
                language = locale.toLanguageTag();
            } catch (IllformedLocaleException error) {
                call.reject("Choose a valid speech language.", "invalid_language");
                return;
            }
            String mode = call.getString("mode", "");
            if (!("on-device".equals(mode) || "system".equals(mode)) || !mode.equals(availableMode())) {
                call.reject("Conversation recognition availability changed. Check the speech options.", "unavailable");
                return;
            }
            Capture capture = new Capture(call, language, mode);
            active = capture;
            if (getPermissionState("microphone") == PermissionState.GRANTED) {
                capture.permissionGranted = true;
                start(capture);
                return;
            }
            permissionRequest = call;
            try {
                requestPermissionForAlias("microphone", call, "microphoneResult");
            } catch (RuntimeException error) {
                finish(capture, null, "permission_denied", false);
            }
        });
    }

    @PermissionCallback
    private void microphoneResult(PluginCall call) {
        if (call == null) return;
        main.post(() -> {
            if (permissionRequest == call) permissionRequest = null;
            Capture capture = active;
            if (capture == null || capture.call != call) {
                call.reject("Conversation recognition cancelled.", "cancelled");
                return;
            }
            if (getPermissionState("microphone") != PermissionState.GRANTED) {
                finish(capture, null, "permission_denied");
                return;
            }
            capture.permissionGranted = true;
            start(capture);
        });
    }

    private boolean isResumed() {
        return getActivity().getLifecycle().getCurrentState().isAtLeast(Lifecycle.State.RESUMED);
    }

    private void start(Capture capture) {
        if (active != capture || capture.recognizer != null || !capture.permissionGranted || !isResumed()) return;
        if (!capture.mode.equals(availableMode())) {
            finish(capture, null, "unavailable");
            return;
        }
        try {
            capture.recognizer = Build.VERSION.SDK_INT >= 31 && capture.mode.equals("on-device")
                ? SpeechRecognizer.createOnDeviceSpeechRecognizer(getContext())
                : SpeechRecognizer.createSpeechRecognizer(getContext());
            capture.recognizer.setRecognitionListener(listener(capture));
            Intent intent = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
                .putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
                .putExtra(RecognizerIntent.EXTRA_LANGUAGE, capture.language)
                .putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1)
                .putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, false);
            capture.timeout = () -> finish(capture, null, "timeout");
            main.postDelayed(capture.timeout, TURN_TIMEOUT_MS);
            capture.recognizer.startListening(intent);
        } catch (SecurityException error) {
            finish(capture, null, "permission_denied");
        } catch (RuntimeException error) {
            finish(capture, null, "unavailable");
        }
    }

    private RecognitionListener listener(Capture capture) {
        return new RecognitionListener() {
            @Override public void onReadyForSpeech(Bundle params) {}
            @Override public void onBeginningOfSpeech() {}
            @Override public void onRmsChanged(float rms) {}
            @Override public void onBufferReceived(byte[] buffer) {}
            @Override public void onEndOfSpeech() {}
            @Override public void onPartialResults(Bundle results) {}
            @Override public void onEvent(int type, Bundle params) {}

            @Override public void onError(int error) {
                String code = switch (error) {
                    case SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> "permission_denied";
                    case SpeechRecognizer.ERROR_AUDIO -> "microphone_unavailable";
                    case SpeechRecognizer.ERROR_NO_MATCH, SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> "no_speech";
                    case SpeechRecognizer.ERROR_NETWORK, SpeechRecognizer.ERROR_NETWORK_TIMEOUT,
                        SpeechRecognizer.ERROR_SERVER, SpeechRecognizer.ERROR_SERVER_DISCONNECTED -> "provider_unavailable";
                    case SpeechRecognizer.ERROR_LANGUAGE_NOT_SUPPORTED,
                        SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE -> "language_unavailable";
                    default -> "unavailable";
                };
                finish(capture, null, code);
            }

            @Override public void onResults(Bundle results) {
                ArrayList<String> words = results == null ? null : results.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION);
                String text = words == null || words.isEmpty() || words.get(0) == null ? "" : words.get(0).trim();
                if (text.isEmpty()) finish(capture, null, "no_speech");
                else if (text.length() > 1200) finish(capture, null, "invalid_text");
                else finish(capture, text, null);
            }
        };
    }

    private boolean finish(Capture capture, String text, String error) {
        return finish(capture, text, error, true);
    }

    private boolean finish(Capture capture, String text, String error, boolean waitForPermissionResult) {
        if (active != capture) return true;
        active = null;
        if (capture.timeout != null) main.removeCallbacks(capture.timeout);
        boolean released = capture.recognizer == null || closeRecognizer(capture.recognizer);
        // Keep Capacitor's saved permission call alive until the OS dismisses its prompt.
        if (permissionRequest == capture.call && waitForPermissionResult) return released;
        if (permissionRequest == capture.call) permissionRequest = null;
        if (!released) capture.call.reject("Conversation recognition could not be stopped.", "stop_failed");
        else if (error == null) capture.call.resolve(new JSObject().put("text", text));
        else capture.call.reject("Conversation recognition did not complete.", error);
        return released;
    }

    private boolean closeRecognizer(SpeechRecognizer recognizer) {
        try {
            recognizer.cancel();
        } catch (RuntimeException ignored) {
            // Destroy still releases the connection if the provider cannot accept Cancel.
        }
        try {
            recognizer.destroy();
            pendingCleanup = null;
            return true;
        } catch (RuntimeException error) {
            pendingCleanup = recognizer;
            return false;
        }
    }

    @PluginMethod
    public void stop(PluginCall call) {
        main.post(() -> {
            boolean released = active != null ? finish(active, null, "cancelled")
                : pendingCleanup == null || closeRecognizer(pendingCleanup);
            if (released) call.resolve();
            else call.reject("Conversation recognition could not be stopped.", "stop_failed");
        });
    }

    @Override protected void handleOnResume() {
        main.post(() -> { if (active != null) start(active); });
    }

    @Override protected void handleOnPause() {
        if (active != null && active.recognizer != null) finish(active, null, "cancelled");
    }

    @Override protected void handleOnStop() {
        if (active != null) finish(active, null, "cancelled");
    }

    @Override protected void handleOnDestroy() {
        if (active != null) finish(active, null, "cancelled");
        if (pendingCleanup != null) closeRecognizer(pendingCleanup);
    }
}
