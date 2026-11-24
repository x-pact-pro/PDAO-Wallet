package org.privatedao.wallet;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.security.NetworkSecurityPolicy;
import android.util.Base64;
import android.util.Log;

import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.solana.mobilewalletadapter.clientlib.protocol.JsonRpc20Client.JsonRpc20InvalidResponseException;
import com.solana.mobilewalletadapter.clientlib.protocol.JsonRpc20Client.JsonRpc20RemoteException;
import com.solana.mobilewalletadapter.clientlib.protocol.MobileWalletAdapterClient;
import com.solana.mobilewalletadapter.clientlib.scenario.LocalAssociationIntentCreator;
import com.solana.mobilewalletadapter.clientlib.scenario.LocalAssociationScenario;
import com.solana.mobilewalletadapter.clientlib.scenario.LocalAssociationScenario.ConnectionFailedException;
import com.solana.mobilewalletadapter.common.ProtocolContract;
import com.solana.mobilewalletadapter.common.WebSocketsTransportContract;
import com.solana.mobilewalletadapter.common.protocol.SessionProperties.ProtocolVersion;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.IOException;
import java.net.URI;
import java.net.URISyntaxException;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.UUID;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

@CapacitorPlugin(name = "NativeMobileWallet")
public class NativeMobileWallet extends Plugin {
    private static final String IDENTITY = "https://main.d1yr54h1b2l04l.amplifyapp.com";
    private static final String ICON = "icons/pdao-128.png";
    private static final String NAME = "PrivateDAO Wallet";
    private static final String CHAIN = ProtocolContract.CHAIN_SOLANA_MAINNET;
    private static final int REQUEST_TIMEOUT_MS = 90_000;
    private static final int CAPABILITIES_TIMEOUT_SECONDS = 3;
    private static final int ACTIVITY_RETURN_GRACE_MS = 2000;
    // 34 attempts, ~30s total backoff and at most 200ms per socket connection.
    private static final int ASSOCIATION_TIMEOUT_SECONDS = 40;
    private enum Operation { CONNECT, TRANSACTION, MESSAGE }
    enum Stage { launch, association, authorize, capabilities, sign }
    private final ExecutorService executor = Executors.newSingleThreadExecutor();
    private final Handler main = new Handler(Looper.getMainLooper());
    // Accessed on the activity thread. Every result belongs to one association.
    private Attempt active;

    private static final class Attempt {
        final PluginCall call;
        final String packageName;
        final String requestId;
        final LocalAssociationScenario scenario = new LocalAssociationScenario(REQUEST_TIMEOUT_MS);
        ActivityResultLauncher<Intent> launcher;
        Future<MobileWalletAdapterClient> association;
        Future<?> task;
        Runnable returned;
        volatile Stage stage = Stage.launch;

        Attempt(PluginCall call, String packageName, String requestId) {
            this.call = call;
            this.packageName = packageName;
            this.requestId = requestId;
        }
    }

    private static final class AuthorizedAccount {
        final byte[] publicKey;
        final String[] features;

        AuthorizedAccount(byte[] publicKey, String[] features) {
            this.publicKey = publicKey;
            this.features = features;
        }
    }

    @PluginMethod
    public void status(PluginCall call) {
        boolean loopback = NetworkSecurityPolicy.getInstance()
            .isCleartextTrafficPermitted(WebSocketsTransportContract.WEBSOCKETS_LOCAL_HOST);
        Map<String, String> providers = new LinkedHashMap<>();
        boolean available = false;
        // PackageManager discovery is scoped to the profile running PrivateDAO.
        if (loopback) {
            for (ResolveInfo candidate : getContext().getPackageManager().queryIntentActivities(
                associationProbe(), PackageManager.MATCH_DEFAULT_ONLY)) {
                if (candidate.activityInfo == null || !candidate.activityInfo.exported) continue;
                available = true;
                String packageName = candidate.activityInfo.packageName;
                String name = providerName(packageName);
                if (name != null) providers.put(packageName, name);
            }
        }
        JSArray installed = new JSArray();
        providers.forEach((packageName, name) -> installed.put(new JSObject().put("packageName", packageName).put("name", name)));
        call.resolve(new JSObject().put("available", available).put("providers", installed));
    }

    private static String providerName(String packageName) {
        if (packageName == null) return null;
        switch (packageName) {
            case "ag.jup.jupiter.android": return "Jupiter";
            case "app.phantom": return "Phantom";
            case "com.solflare.mobile": return "Solflare";
            default: return null;
        }
    }

    private static Intent associationProbe() {
        return new Intent(Intent.ACTION_VIEW, Uri.parse("solana-wallet:/v1/associate/local"))
            .addCategory(Intent.CATEGORY_BROWSABLE);
    }

    @PluginMethod
    public void connect(PluginCall call) {
        getActivity().runOnUiThread(() -> launch(call, Operation.CONNECT, null, null));
    }

    @PluginMethod
    public void signTransaction(PluginCall call) {
        sign(call, Operation.TRANSACTION, "transaction", 1232);
    }

    @PluginMethod
    public void signMessage(PluginCall call) {
        sign(call, Operation.MESSAGE, "message", 65_536);
    }

    private void sign(PluginCall call, Operation operation, String field, int limit) {
        byte[] payload = decode(call.getString(field), limit);
        byte[] account = decode(call.getString("account"), 32);
        if (payload == null || account == null || account.length != 32) {
            reject(call, "ERROR_INVALID_PAYLOAD", Stage.sign);
            return;
        }
        getActivity().runOnUiThread(() -> launch(call, operation, payload, account));
    }

    @PluginMethod
    public void cancel(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            if (active != null && matchesCancel(active.packageName, active.requestId,
                requestedPackage(call), call.getString("requestId"))) {
                finish(active, null, "ERROR_ASSOCIATION_CANCELLED");
            }
            call.resolve();
        });
    }

    static boolean matchesCancel(String activePackage, String activeId, String packageName, String requestId) {
        return Objects.equals(activePackage, packageName) && Objects.equals(activeId, requestId);
    }

    private static String requestedPackage(PluginCall call) {
        if (!call.getData().has("packageName")) return null;
        return call.getString("packageName", "");
    }

    private void launch(PluginCall call, Operation operation, byte[] payload, byte[] account) {
        String packageName = requestedPackage(call);
        if (packageName != null && providerName(packageName) == null) {
            reject(call, "ERROR_WALLET_NOT_FOUND", Stage.launch);
            return;
        }
        if (active != null) {
            reject(call, "ERROR_ASSOCIATION_PENDING", active.stage);
            return;
        }
        if (!NetworkSecurityPolicy.getInstance()
            .isCleartextTrafficPermitted(WebSocketsTransportContract.WEBSOCKETS_LOCAL_HOST)) {
            reject(call, "ERROR_LOOPBACK_ACCESS_BLOCKED", Stage.launch);
            return;
        }
        Attempt attempt = new Attempt(call, packageName, call.getString("requestId"));
        active = attempt;
        // Each key isolates a late result from a cancelled/expired chooser from the next attempt.
        try {
            attempt.launcher = getActivity().getActivityResultRegistry().register(
                "pdao-mwa-" + UUID.randomUUID(), new ActivityResultContracts.StartActivityForResult(), result -> {
                    if (result.getResultCode() == Activity.RESULT_CANCELED) activityReturned(attempt);
                });
            // The SDK creates the intent from this scenario's port and association key.
            // Do not accept a wallet-supplied URI or relay a token across Android wallet choices.
            Intent intent = LocalAssociationIntentCreator.createAssociationIntent(
                null, attempt.scenario.getPort(), attempt.scenario.getSession());
            if (packageName != null) {
                intent.setPackage(packageName);
                boolean handlesAssociation = getContext().getPackageManager()
                    .queryIntentActivities(intent, PackageManager.MATCH_DEFAULT_ONLY).stream()
                    .anyMatch(receiver -> receiver.activityInfo != null && receiver.activityInfo.exported &&
                        packageName.equals(receiver.activityInfo.packageName));
                if (!handlesAssociation) {
                    finish(attempt, null, "ERROR_WALLET_NOT_FOUND");
                    return;
                }
            }
            attempt.launcher.launch(intent);
            debug(attempt, packageName == null ? "mwa_chooser" : packageName);
            attempt.stage = Stage.association;
            attempt.association = attempt.scenario.start();
            attempt.task = executor.submit(() -> transact(attempt, operation, payload, account));
        } catch (ActivityNotFoundException exception) {
            finish(attempt, null, "ERROR_WALLET_NOT_FOUND");
        } catch (RuntimeException exception) {
            finish(attempt, null, "ERROR_SESSION_CLOSED");
        }
    }

    private void activityReturned(Attempt attempt) {
        if (active != attempt || attempt.returned != null) return;
        // Some wallet activities return Android's default RESULT_CANCELED while their
        // MWA response is in flight. Only use the result to dismiss a chooser that
        // returned before there was an encrypted session (or a definitive transport error).
        attempt.returned = () -> {
            if (active == attempt && cancelOnActivityReturn(attempt.association)) {
                finish(attempt, null, "ERROR_ASSOCIATION_CANCELLED");
            }
        };
        main.postDelayed(attempt.returned, ACTIVITY_RETURN_GRACE_MS);
    }

    static boolean cancelOnActivityReturn(Future<?> association) {
        return association == null || !association.isDone();
    }

    private void transact(Attempt attempt, Operation operation, byte[] payload, byte[] account) {
        JSObject response = null;
        String failure = "ERROR_MWA_RESPONSE";
        try {
            MobileWalletAdapterClient client = attempt.association.get(ASSOCIATION_TIMEOUT_SECONDS, TimeUnit.SECONDS);
            debug(attempt, "Encrypted Android MWA loopback session established");
            attempt.stage = Stage.authorize;
            boolean legacy = attempt.scenario.getSession().getSessionProperties().protocolVersion == ProtocolVersion.LEGACY;
            List<AuthorizedAccount> authorized = authorize(client, legacy, account);
            if (authorized.isEmpty()) throw new RequestFailure("ERROR_MWA_CHAIN");
            debug(attempt, "authorization_received");
            JSArray versions = new JSArray();
            if (operation != Operation.MESSAGE) {
                attempt.stage = Stage.capabilities;
                try {
                    MobileWalletAdapterClient.GetCapabilitiesResult capabilities =
                        client.getCapabilities().get(CAPABILITIES_TIMEOUT_SECONDS, TimeUnit.SECONDS);
                    if (legacy || Arrays.asList(capabilities.supportedOptionalFeatures)
                        .contains(ProtocolContract.FEATURE_ID_SIGN_TRANSACTIONS)) {
                        for (Object version : capabilities.supportedTransactionVersions) {
                            if ("legacy".equals(version) || Integer.valueOf(0).equals(version)) versions.put(version);
                        }
                    }
                } catch (IOException | ExecutionException | TimeoutException exception) {
                    debug(attempt, "capabilities_unavailable");
                    if (operation == Operation.TRANSACTION) throw exception;
                }
                if (operation == Operation.TRANSACTION && versions.length() == 0) {
                    throw new RequestFailure("ERROR_WALLET_CAPABILITIES");
                }
            }
            attempt.stage = Stage.authorize;
            JSArray accounts = new JSArray();
            boolean matchingSigner = false;
            for (AuthorizedAccount entry : authorized) {
                boolean canSign = versions.length() > 0 && allows(entry.features, ProtocolContract.FEATURE_ID_SIGN_TRANSACTIONS, "solana:signTransaction");
                // sign_messages is mandatory in MWA. The optional capabilities list omits it.
                boolean canSignMessage = allows(entry.features, ProtocolContract.FEATURE_ID_SIGN_MESSAGES, "solana:signMessage");
                accounts.put(new JSObject().put("publicKey", encode(entry.publicKey))
                    .put("canSign", canSign).put("canSignMessage", canSignMessage));
                matchingSigner |= (operation == Operation.MESSAGE ? canSignMessage : canSign) &&
                    Arrays.equals(account, entry.publicKey);
            }
            if (operation == Operation.CONNECT) {
                response = new JSObject().put("accounts", accounts).put("versions", versions);
            } else if (!matchingSigner) {
                failure = "ERROR_ACCOUNT_CHANGED";
            } else if (operation == Operation.TRANSACTION) {
                attempt.stage = Stage.sign;
                byte[][] signed = client.signTransactions(new byte[][] { payload }).get().signedPayloads;
                if (signed.length == 1 && signed[0].length <= 1232) {
                    response = new JSObject().put("signedTransaction", encode(signed[0]));
                }
            } else {
                attempt.stage = Stage.sign;
                MobileWalletAdapterClient.SignMessagesResult.SignedMessage[] signed =
                    client.signMessagesDetached(new byte[][] { payload }, new byte[][] { account }).get().messages;
                if (signed.length == 1 && Arrays.equals(payload, signed[0].message) &&
                    signed[0].addresses.length == 1 && Arrays.equals(account, signed[0].addresses[0]) &&
                    signed[0].signatures.length == 1 && signed[0].signatures[0].length == 64) {
                    response = new JSObject().put("signature", encode(signed[0].signatures[0]));
                }
            }
        } catch (Exception exception) {
            if (exception instanceof InterruptedException) Thread.currentThread().interrupt();
            failure = failureCode(exception);
        }
        JSObject result = response;
        String code = failure;
        main.post(() -> finish(attempt, result, code));
    }

    private static List<AuthorizedAccount> authorize(MobileWalletAdapterClient client, boolean legacy, byte[] account)
        throws IOException, JSONException, URISyntaxException, ExecutionException, InterruptedException {
        // Clientlib 2.1.0 reads only element zero of each account's chains and features.
        // Use its encrypted JSON-RPC transport and parse the authorization fields we consume.
        JSONObject identity = new JSONObject().put(ProtocolContract.PARAMETER_IDENTITY_URI, IDENTITY)
            .put(ProtocolContract.PARAMETER_IDENTITY_ICON, ICON).put(ProtocolContract.PARAMETER_IDENTITY_NAME, NAME);
        JSONObject params = new JSONObject().put(ProtocolContract.PARAMETER_IDENTITY, identity);
        if (legacy) {
            params.put(ProtocolContract.PARAMETER_CLUSTER, ProtocolContract.CLUSTER_MAINNET_BETA);
        } else {
            params.put(ProtocolContract.PARAMETER_CHAIN, CHAIN);
            if (account != null) params.put(ProtocolContract.PARAMETER_ADDRESSES, new JSONArray().put(encode(account)));
        }
        Object value = client.methodCall(ProtocolContract.METHOD_AUTHORIZE, params, REQUEST_TIMEOUT_MS).get();
        JSONArray rawAccounts = approvedAccounts(value);
        List<AuthorizedAccount> accounts = new ArrayList<>();
        for (int i = 0; i < rawAccounts.length(); i++) {
            JSONObject entry = rawAccounts.getJSONObject(i);
            byte[] publicKey = decodeAddress(requireString(entry, ProtocolContract.RESULT_ACCOUNTS_ADDRESS));
            String[] chains = optionalStrings(entry, ProtocolContract.RESULT_ACCOUNTS_CHAINS);
            String[] features = optionalStrings(entry, ProtocolContract.RESULT_SUPPORTED_FEATURES);
            if (mainnet(chains, legacy)) accounts.add(new AuthorizedAccount(publicKey, features));
        }
        return accounts;
    }

    private static JSONArray approvedAccounts(Object value) throws JSONException, URISyntaxException {
        if (!(value instanceof JSONObject)) throw new JSONException("Expected authorization object");
        JSONObject approved = (JSONObject) value;
        if (requireString(approved, ProtocolContract.RESULT_AUTH_TOKEN).trim().isEmpty()) {
            throw new JSONException("Empty authorization token");
        }
        if (approved.has(ProtocolContract.RESULT_WALLET_URI_BASE)) {
            URI endpoint = new URI(requireString(approved, ProtocolContract.RESULT_WALLET_URI_BASE));
            if (!"https".equalsIgnoreCase(endpoint.getScheme()) || endpoint.getHost() == null) {
                throw new JSONException("Invalid wallet endpoint");
            }
        }
        JSONArray accounts = approved.getJSONArray(ProtocolContract.RESULT_ACCOUNTS);
        if (accounts.length() == 0) throw new JSONException("Empty account list");
        return accounts;
    }

    private static String requireString(JSONObject object, String key) throws JSONException {
        Object value = object.get(key);
        if (!(value instanceof String)) throw new JSONException("Expected string");
        return (String) value;
    }

    private static String[] optionalStrings(JSONObject object, String key) throws JSONException {
        if (!object.has(key)) return null;
        JSONArray values = object.getJSONArray(key);
        String[] strings = new String[values.length()];
        for (int i = 0; i < strings.length; i++) {
            Object value = values.get(i);
            if (!(value instanceof String)) throw new JSONException("Expected string array");
            strings[i] = (String) value;
        }
        return strings;
    }

    static boolean mainnet(String[] chains, boolean legacy) {
        if (chains == null) return true; // The explicit mainnet request scopes single-chain responses.
        return Arrays.asList(chains).contains(CHAIN) ||
            (legacy && Arrays.asList(chains).contains(ProtocolContract.CLUSTER_MAINNET_BETA));
    }

    static boolean allows(String[] features, String protocolFeature, String standardFeature) {
        return features == null || Arrays.asList(features).contains(protocolFeature) ||
            Arrays.asList(features).contains(standardFeature);
    }

    private static final class RequestFailure extends Exception {
        final String code;

        RequestFailure(String code) { this.code = code; }
    }

    static String failureCode(Exception exception) {
        Throwable cause = exception instanceof ExecutionException ? exception.getCause() : exception;
        if (cause instanceof RequestFailure) return ((RequestFailure) cause).code;
        if (cause instanceof TimeoutException) return "ERROR_SESSION_TIMEOUT";
        if (cause instanceof ConnectionFailedException) return "ERROR_MWA_ASSOCIATION";
        if (cause instanceof JSONException || cause instanceof URISyntaxException ||
            cause instanceof JsonRpc20InvalidResponseException) return "ERROR_MWA_RESPONSE";
        if (cause instanceof JsonRpc20RemoteException) {
            int code = ((JsonRpc20RemoteException) cause).code;
            if (code == ProtocolContract.ERROR_AUTHORIZATION_FAILED) return "ERROR_AUTHORIZATION_FAILED";
            if (code == ProtocolContract.ERROR_NOT_SIGNED) return "ERROR_ASSOCIATION_CANCELLED";
            if (code == ProtocolContract.ERROR_ATTEST_ORIGIN_ANDROID) return "ERROR_ANDROID_IDENTITY";
            if (code == ProtocolContract.ERROR_CLUSTER_NOT_SUPPORTED) return "ERROR_MWA_CHAIN";
            return "ERROR_MWA_RESPONSE";
        }
        return "ERROR_SESSION_CLOSED";
    }

    private static void reject(PluginCall call, String code, Stage stage) {
        String message = "ERROR_WALLET_NOT_FOUND".equals(code)
            ? "Install a compatible Solana wallet in the same Android profile as PrivateDAO Wallet."
            : "Native wallet request did not complete.";
        call.reject(message, code, new JSObject().put("stage", stage.name()));
    }

    private void debug(Attempt attempt, String outcome) {
        if ((getContext().getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0) {
            Log.d("PDAOMobileWallet", attempt.stage.name() + " " + outcome);
        }
    }

    private void finish(Attempt attempt, JSObject result, String code) {
        if (active != attempt) return;
        active = null;
        if (attempt.returned != null) main.removeCallbacks(attempt.returned);
        if (attempt.launcher != null) attempt.launcher.unregister();
        if (attempt.task != null) attempt.task.cancel(true);
        attempt.scenario.close();
        if (result != null) attempt.call.resolve(result);
        else {
            debug(attempt, code);
            reject(attempt.call, code, attempt.stage);
        }
    }

    @Override
    protected void handleOnDestroy() {
        if (active != null) finish(active, null, "ERROR_SESSION_CLOSED");
        executor.shutdownNow();
    }

    private static byte[] decode(String value, int maxBytes) {
        if (value == null || value.length() > ((maxBytes + 2) / 3) * 4) return null;
        try {
            byte[] decoded = Base64.decode(value, Base64.NO_WRAP);
            return decoded.length > 0 && decoded.length <= maxBytes && encode(decoded).equals(value) ? decoded : null;
        } catch (IllegalArgumentException exception) {
            return null;
        }
    }

    static byte[] decodeAddress(String address) throws JSONException {
        if (address.length() != 43 && address.length() != 44) throw new JSONException("Invalid public key length");
        try {
            byte[] key = java.util.Base64.getDecoder().decode(address);
            String canonical = java.util.Base64.getEncoder().encodeToString(key);
            if (key.length == 32 && (canonical.equals(address) || canonical.equals(address + "="))) return key;
        } catch (IllegalArgumentException ignored) {
            // Return only the bounded parsing stage to the caller.
        }
        throw new JSONException("Invalid public key encoding");
    }

    private static String encode(byte[] value) {
        return Base64.encodeToString(value, Base64.NO_WRAP);
    }
}
