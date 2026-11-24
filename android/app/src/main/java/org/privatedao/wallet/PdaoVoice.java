package org.privatedao.wallet;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.speech.RecognizerIntent;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.util.ArrayList;
import java.util.IllformedLocaleException;
import java.util.Locale;
import java.util.UUID;
import java.util.concurrent.ThreadLocalRandom;

@CapacitorPlugin(name = "PdaoVoice")
public final class PdaoVoice extends Plugin {
    // Only the activity thread may mutate operation state. Callback identity also isolates retries.
    private PluginCall recognition;
    // This activity-owned range lets Stop dismiss only our own external recognizer.
    private static final int FIRST_REQUEST = 0x6000, LAST_REQUEST = 0x6fff;
    private int requestCode = ThreadLocalRandom.current().nextInt(FIRST_REQUEST, LAST_REQUEST + 1);
    private PluginCall playback;
    private TextToSpeech speaker;

    private Locale language(PluginCall call) {
        try {
            Locale locale = new Locale.Builder().setLanguageTag(call.getString("language", "en-US")).build();
            if (!locale.getLanguage().isEmpty()) return locale;
        } catch (IllformedLocaleException ignored) {}
        call.reject("Choose a valid speech language.", "invalid_language");
        return null;
    }

    @PluginMethod
    public void availability(PluginCall call) {
        Intent recognizer = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
        Intent engines = new Intent(TextToSpeech.Engine.INTENT_ACTION_TTS_SERVICE);
        call.resolve(new JSObject()
            .put("input", recognizer.resolveActivity(getContext().getPackageManager()) != null)
            .put("output", !getContext().getPackageManager().queryIntentServices(engines, 0).isEmpty()));
    }

    private boolean busy(PluginCall call) {
        if (recognition == null && playback == null) return false;
        call.reject("A voice request is already active.", "busy");
        return true;
    }

    @PluginMethod
    public void recognize(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            Locale locale = language(call);
            if (locale == null || busy(call)) return;
            recognition = call;
            Intent intent = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
                .putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
                .putExtra(RecognizerIntent.EXTRA_LANGUAGE, locale.toLanguageTag())
                .putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1);
            try {
                requestCode = requestCode == LAST_REQUEST ? FIRST_REQUEST : requestCode + 1;
                getActivity().startActivityForResult(intent, requestCode);
            } catch (ActivityNotFoundException error) {
                recognition = null;
                call.reject("Speech recognition is unavailable.", "unsupported");
            } catch (RuntimeException error) {
                recognition = null;
                call.reject("Speech recognition could not start.", "unavailable");
            }
        });
    }

    static boolean ownsRequest(int code) { return code >= FIRST_REQUEST && code <= LAST_REQUEST; }

    void receiveRecognition(int code, int resultCode, Intent data) {
        if (recognition == null || code != requestCode) return;
        PluginCall call = recognition;
        recognition = null;
        if (resultCode != Activity.RESULT_OK) {
            call.reject("Dictation was cancelled.", "cancelled");
            return;
        }
        ArrayList<String> words = data == null ? null : data.getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS);
        String text = words == null || words.isEmpty() || words.get(0) == null ? "" : words.get(0).trim();
        if (text.isEmpty()) call.reject("No speech was recognized.", "no-speech");
        else if (text.length() > 1200) call.reject("Dictation exceeded the question length.", "too_long");
        else call.resolve(new JSObject().put("text", text));
    }

    @PluginMethod
    public void speak(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            Locale locale = language(call);
            if (locale == null || busy(call)) return;
            String text = call.getString("text", "").trim();
            if (text.isEmpty() || text.length() > 6000) {
                call.reject("Select a reply of up to 6000 characters.", "invalid_text");
                return;
            }
            playback = call;
            try {
                speaker = new TextToSpeech(getContext().getApplicationContext(), status ->
                    // Post even if engine initialization calls us synchronously.
                    getActivity().getWindow().getDecorView().post(() -> startPlayback(call, locale, text, status)));
            } catch (RuntimeException error) {
                finishPlayback(call, "unavailable");
            }
        });
    }

    private void startPlayback(PluginCall call, Locale locale, String text, int status) {
        if (playback != call) return;
        if (status != TextToSpeech.SUCCESS || speaker == null) {
            finishPlayback(call, "unavailable");
            return;
        }
        if (speaker.setLanguage(locale) < TextToSpeech.LANG_AVAILABLE) {
            finishPlayback(call, "language-not-supported");
            return;
        }
        final String last = UUID.randomUUID().toString();
        speaker.setOnUtteranceProgressListener(new UtteranceProgressListener() {
            @Override public void onStart(String id) {}
            @Override public void onDone(String id) {
                if (last.equals(id)) getActivity().runOnUiThread(() -> finishPlayback(call, null));
            }
            @Override public void onError(String id) {
                getActivity().runOnUiThread(() -> finishPlayback(call, "unavailable"));
            }
            @Override public void onStop(String id, boolean interrupted) {
                getActivity().runOnUiThread(() -> finishPlayback(call, "cancelled"));
            }
        });
        int start = 0;
        while (start < text.length()) {
            int end = Math.min(text.length(), start + TextToSpeech.getMaxSpeechInputLength());
            if (end < text.length()) {
                int space = text.lastIndexOf(' ', end - 1);
                if (space > start) end = space + 1;
                else if (Character.isHighSurrogate(text.charAt(end - 1))) end--;
            }
            String id = end == text.length() ? last : UUID.randomUUID().toString();
            if (speaker.speak(text.substring(start, end), TextToSpeech.QUEUE_ADD, null, id) == TextToSpeech.ERROR) {
                finishPlayback(call, "unavailable");
                return;
            }
            start = end;
        }
    }

    private void finishPlayback(PluginCall call, String error) {
        if (playback != call) return;
        playback = null;
        if (speaker != null) {
            speaker.stop();
            speaker.shutdown();
            speaker = null;
        }
        if (error == null) call.resolve();
        else call.reject("Voice playback ended without completing.", error);
    }

    private void stopActive() {
        if (recognition != null) {
            PluginCall pending = recognition;
            recognition = null;
            getActivity().finishActivity(requestCode);
            pending.reject("Dictation was cancelled.", "cancelled");
        }
        if (playback != null) finishPlayback(playback, "cancelled");
    }

    @PluginMethod
    public void stop(PluginCall call) {
        getActivity().runOnUiThread(() -> { stopActive(); call.resolve(); });
    }

    @Override protected void handleOnPause() {
        if (playback != null) finishPlayback(playback, "cancelled");
    }

    @Override protected void handleOnDestroy() { stopActive(); }
}
