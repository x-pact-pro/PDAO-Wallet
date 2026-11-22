package org.privatedao.wallet;

import android.content.ComponentName;
import android.content.Intent;
import android.content.pm.ActivityInfo;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.webkit.WebMessage;
import android.webkit.WebMessagePort;
import android.webkit.WebView;

import androidx.lifecycle.Lifecycle;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONArray;

import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Arrays;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.regex.Pattern;

@CapacitorPlugin(name = "NativeWalletConnectHandoff")
public final class NativeWalletConnectHandoff extends Plugin {
    private static final String APP_ORIGIN = "https://localhost";
    private static final String PROBE = "wc:0000000000000000000000000000000000000000000000000000000000000000@2";
    private static final Pattern PAIRING = Pattern.compile("wc:([a-f0-9]{64})@2\\?([a-zA-Z0-9&=\\-]+)");
    private static final Pattern KEY = Pattern.compile("[a-f0-9]{64}");
    private static final Pattern TIMESTAMP = Pattern.compile("[0-9]{1,10}");
    private static final Pattern REQUEST_ID = Pattern.compile("[a-f0-9-]{36}");
    private static final int MAX_PENDING_TOPICS = 32;

    private record Wallet(String id, String name) {}
    private record Pairing(String topic, long expiry) {}

    private static final List<Wallet> WALLETS = Arrays.asList(
        new Wallet("io.metamask", "MetaMask"),
        new Wallet("org.toshi", "Coinbase Wallet"),
        new Wallet("com.binance.dev", "Binance"),
        new Wallet("com.bybit.app", "Bybit"),
        new Wallet("ag.jup.jupiter.android", "Jupiter"),
        new Wallet("com.wallet.crypto.trustapp", "Trust Wallet"),
        new Wallet("com.bitget.exchange", "Bitget")
    );

    private final Map<String, Long> launched = new HashMap<>();

    @PluginMethod
    public void prepareLaunch(PluginCall call) {
        String id = call.getString("id", "");
        String walletId = call.getString("walletId", "");
        if (!REQUEST_ID.matcher(id).matches() || WALLETS.stream().noneMatch(wallet -> wallet.id().equals(walletId))) {
            call.reject("The selected wallet is unavailable.", "wallet_unavailable");
            return;
        }
        getActivity().runOnUiThread(() -> {
            WebView view = getBridge().getWebView();
            // Capacitor logs PluginCall arguments in debug builds. Transfer a one-use port to the bundled main frame;
            // the pairing URI will only travel on that origin-restricted channel.
            try {
                WebMessagePort[] ports = view.createWebMessageChannel();
                WebMessagePort nativePort = ports[0];
                nativePort.setWebMessageCallback(new WebMessagePort.WebMessageCallback() {
                    private boolean used;

                    @Override public void onMessage(WebMessagePort port, WebMessage message) {
                        if (used) return;
                        used = true;
                        String uri = message.getData();
                        String status = uri == null ? "invalid_pairing" : launch(walletId, uri);
                        port.postMessage(new WebMessage(status));
                    }
                });
                new Handler(Looper.getMainLooper()).postDelayed(nativePort::close, 8_000);
                view.postWebMessage(new WebMessage(id, new WebMessagePort[] { ports[1] }), Uri.parse(APP_ORIGIN));
                call.resolve();
            } catch (RuntimeException error) {
                call.reject("Could not open the selected wallet.", "launch_failed");
            }
        });
    }

    @PluginMethod
    public void listWallets(PluginCall call) {
        JSONArray installed = new JSONArray();
        for (Wallet wallet : WALLETS) {
            Intent probe = new Intent(Intent.ACTION_VIEW, Uri.parse(PROBE)).setPackage(wallet.id());
            if (resolve(probe, wallet.id()) != null) {
                installed.put(new JSObject().put("id", wallet.id()).put("name", wallet.name()));
            }
        }
        call.resolve(new JSObject().put("wallets", installed));
    }

    private ComponentName resolve(Intent intent, String walletId) {
        ResolveInfo result = getContext().getPackageManager().resolveActivity(intent, PackageManager.MATCH_DEFAULT_ONLY);
        ActivityInfo activity = result == null ? null : result.activityInfo;
        if (activity == null || !activity.enabled || !activity.exported || !walletId.equals(activity.packageName)) return null;
        return new ComponentName(walletId, activity.name);
    }

    private String launch(String walletId, String uri) {
        if (!getActivity().getLifecycle().getCurrentState().isAtLeast(Lifecycle.State.RESUMED)) return "not_foreground";
        long now = System.currentTimeMillis() / 1000;
        Pairing pairing = freshPairing(uri, now);
        if (pairing == null) return "invalid_pairing";
        launched.values().removeIf(expiry -> expiry <= now);
        if (launched.containsKey(pairing.topic()) || launched.size() >= MAX_PENDING_TOPICS) return "invalid_pairing";

        // Activity matching needs the scheme only. Keep the secret out of package manager queries.
        Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(PROBE)).setPackage(walletId);
        try {
            ComponentName target = resolve(intent, walletId);
            if (target == null) return "wallet_unavailable";
            getActivity().startActivity(intent.setComponent(target).setData(Uri.parse(uri)));
            launched.put(pairing.topic(), pairing.expiry());
            return "launched";
        } catch (RuntimeException error) {
            return "launch_failed";
        }
    }

    private static Pairing freshPairing(String uri, long now) {
        if (uri.length() > 256) return null;
        var match = PAIRING.matcher(uri);
        if (!match.matches()) return null;
        Map<String, String> fields = new HashMap<>();
        for (String field : match.group(2).split("&", -1)) {
            int separator = field.indexOf('=');
            if (separator < 1 || fields.putIfAbsent(field.substring(0, separator), field.substring(separator + 1)) != null) return null;
        }
        String expiryValue = fields.getOrDefault("expiryTimestamp", "");
        String key = fields.getOrDefault("symKey", "");
        if (fields.size() != 3 || !"irn".equals(fields.get("relay-protocol")) ||
                !KEY.matcher(key).matches() || !TIMESTAMP.matcher(expiryValue).matches()) return null;
        long expiry = Long.parseLong(expiryValue);
        if (expiry <= now || expiry > now + 300) return null;

        String topic = match.group(1);
        try {
            byte[] secret = new byte[32];
            for (int i = 0; i < secret.length; i++) secret[i] = (byte) Integer.parseInt(key.substring(i * 2, i * 2 + 2), 16);
            byte[] expected = MessageDigest.getInstance("SHA-256").digest(secret);
            for (int i = 0; i < expected.length; i++) {
                if (Byte.toUnsignedInt(expected[i]) != Integer.parseInt(topic.substring(i * 2, i * 2 + 2), 16)) return null;
            }
            return new Pairing(topic, expiry);
        } catch (NoSuchAlgorithmException error) {
            return null;
        }
    }
}
