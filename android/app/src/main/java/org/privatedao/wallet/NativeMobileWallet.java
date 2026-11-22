package org.privatedao.wallet;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.pm.ApplicationInfo;
import android.net.Uri;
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
import com.solana.mobilewalletadapter.clientlib.protocol.JsonRpc20Client.JsonRpc20RemoteException;
import com.solana.mobilewalletadapter.clientlib.protocol.MobileWalletAdapterClient;
import com.solana.mobilewalletadapter.clientlib.protocol.MobileWalletAdapterClient.AuthorizationResult;
import com.solana.mobilewalletadapter.clientlib.scenario.LocalAssociationIntentCreator;
import com.solana.mobilewalletadapter.clientlib.scenario.LocalAssociationScenario;
import com.solana.mobilewalletadapter.common.ProtocolContract;
import com.solana.mobilewalletadapter.common.WebSocketsTransportContract;
import com.solana.mobilewalletadapter.common.protocol.SessionProperties.ProtocolVersion;

import java.util.Arrays;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

@CapacitorPlugin(name = "NativeMobileWallet")
public class NativeMobileWallet extends Plugin {
    private static final Uri IDENTITY = Uri.parse("https://main.d1yr54h1b2l04l.amplifyapp.com");
    private static final Uri ICON = Uri.parse("icons/pdao-128.png");
    private static final String NAME = "PrivateDAO Wallet";
    private static final String CHAIN = "solana:mainnet";
    private static final int REQUEST_TIMEOUT_MS = 90_000;
    // 34 attempts, ~30s total backoff and at most 200ms per socket connection.
    private static final int ASSOCIATION_TIMEOUT_SECONDS = 40;
    private enum Operation { CONNECT, TRANSACTION, MESSAGE }
    private final ExecutorService executor = Executors.newSingleThreadExecutor();
    // Accessed on the activity thread. Every result belongs to one association.
    private Attempt active;

    private static final class Attempt {
        final PluginCall call;
        final LocalAssociationScenario scenario = new LocalAssociationScenario(REQUEST_TIMEOUT_MS);
        ActivityResultLauncher<Intent> launcher;

        Attempt(PluginCall call) {
            this.call = call;
        }
    }

    @PluginMethod
    public void status(PluginCall call) {
        Intent probe = new Intent(Intent.ACTION_VIEW, Uri.parse("solana-wallet:/v1/associate/local"))
            .addCategory(Intent.CATEGORY_BROWSABLE);
        boolean installed = probe.resolveActivity(getContext().getPackageManager()) != null;
        boolean loopback = NetworkSecurityPolicy.getInstance()
            .isCleartextTrafficPermitted(WebSocketsTransportContract.WEBSOCKETS_LOCAL_HOST);
        call.resolve(new JSObject().put("available", installed && loopback));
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
            call.reject("Invalid payload or account.", "ERROR_INVALID_PAYLOAD");
            return;
        }
        getActivity().runOnUiThread(() -> launch(call, operation, payload, account));
    }

    @PluginMethod
    public void cancel(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            if (active != null) finish(active, null, "ERROR_ASSOCIATION_CANCELLED");
            call.resolve();
        });
    }

    private void launch(PluginCall call, Operation operation, byte[] payload, byte[] account) {
        if (active != null) {
            call.reject("Wallet request already in progress.", "ERROR_ASSOCIATION_PENDING");
            return;
        }
        if (!NetworkSecurityPolicy.getInstance()
            .isCleartextTrafficPermitted(WebSocketsTransportContract.WEBSOCKETS_LOCAL_HOST)) {
            call.reject("Local wallet transport unavailable.", "ERROR_LOOPBACK_ACCESS_BLOCKED");
            return;
        }
        Attempt attempt = new Attempt(call);
        active = attempt;
        // Each key isolates a late result from a cancelled/expired chooser from the next attempt.
        try {
            attempt.launcher = getActivity().getActivityResultRegistry().register(
                "pdao-mwa-" + UUID.randomUUID(), new ActivityResultContracts.StartActivityForResult(), result -> {
                    if (result.getResultCode() == Activity.RESULT_CANCELED) {
                        finish(attempt, null, "ERROR_ASSOCIATION_CANCELLED");
                    }
                });
            // The SDK creates the intent from this scenario's port and association key.
            // Do not accept a wallet-supplied URI or relay a token across Android wallet choices.
            Intent intent = LocalAssociationIntentCreator.createAssociationIntent(
                null, attempt.scenario.getPort(), attempt.scenario.getSession());
            attempt.launcher.launch(intent);
            executor.execute(() -> transact(attempt, operation, payload, account));
        } catch (ActivityNotFoundException exception) {
            finish(attempt, null, "ERROR_WALLET_NOT_FOUND");
        } catch (RuntimeException exception) {
            finish(attempt, null, "ERROR_SESSION_CLOSED");
        }
    }

    private void transact(Attempt attempt, Operation operation, byte[] payload, byte[] account) {
        JSObject response = null;
        String failure = "ERROR_SESSION_TIMEOUT";
        try {
            MobileWalletAdapterClient client = attempt.scenario.start().get(ASSOCIATION_TIMEOUT_SECONDS, TimeUnit.SECONDS);
            if ((getContext().getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0) {
                Log.d("PDAOMobileWallet", "Encrypted Android MWA loopback session established");
            }
            failure = "ERROR_SESSION_CLOSED";
            boolean legacy = attempt.scenario.getSession().getSessionProperties().protocolVersion == ProtocolVersion.LEGACY;
            // Request signing capabilities before permission. No transaction leaves the app during connect.
            MobileWalletAdapterClient.GetCapabilitiesResult capabilities = client.getCapabilities().get();
            boolean supportsTransactions = legacy || Arrays.asList(capabilities.supportedOptionalFeatures)
                .contains(ProtocolContract.FEATURE_ID_SIGN_TRANSACTIONS);
            if (operation == Operation.TRANSACTION && !supportsTransactions) {
                throw new IllegalStateException("Wallet does not support the requested signing method.");
            }
            AuthorizationResult authorization = legacy
                ? client.authorize(IDENTITY, ICON, NAME, "mainnet-beta").get()
                : client.authorize(IDENTITY, ICON, NAME, CHAIN, null, null,
                    account == null ? null : new byte[][] { account }, null).get();
            JSArray versions = new JSArray();
            if (supportsTransactions) {
                for (Object version : capabilities.supportedTransactionVersions) {
                    if ("legacy".equals(version) || Integer.valueOf(0).equals(version)) versions.put(version);
                }
            }
            JSArray accounts = new JSArray();
            boolean matchingSigner = false;
            for (AuthorizationResult.AuthorizedAccount authorized : authorization.accounts) {
                if (authorized.publicKey.length != 32 || (authorized.chains != null &&
                    !Arrays.asList(authorized.chains).contains(CHAIN))) continue;
                boolean canSign = supportsTransactions && allows(authorized, ProtocolContract.FEATURE_ID_SIGN_TRANSACTIONS, "solana:signTransaction");
                // sign_messages is mandatory in MWA. The optional capabilities list omits it.
                boolean canSignMessage = allows(authorized, ProtocolContract.FEATURE_ID_SIGN_MESSAGES, "solana:signMessage");
                accounts.put(new JSObject().put("publicKey", encode(authorized.publicKey))
                    .put("canSign", canSign).put("canSignMessage", canSignMessage));
                matchingSigner |= (operation == Operation.MESSAGE ? canSignMessage : canSign) &&
                    Arrays.equals(account, authorized.publicKey);
            }
            if (operation == Operation.CONNECT) {
                response = new JSObject().put("accounts", accounts).put("versions", versions);
            } else if (!matchingSigner) {
                failure = "ERROR_ACCOUNT_CHANGED";
            } else if (operation == Operation.TRANSACTION) {
                byte[][] signed = client.signTransactions(new byte[][] { payload }).get().signedPayloads;
                if (signed.length == 1 && signed[0].length <= 1232) {
                    response = new JSObject().put("signedTransaction", encode(signed[0]));
                }
            } else {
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
            Throwable cause = exception.getCause();
            if (cause instanceof JsonRpc20RemoteException) {
                int code = ((JsonRpc20RemoteException) cause).code;
                if (code == ProtocolContract.ERROR_AUTHORIZATION_FAILED || code == ProtocolContract.ERROR_NOT_SIGNED) {
                    failure = "ERROR_ASSOCIATION_CANCELLED";
                } else if (code == ProtocolContract.ERROR_ATTEST_ORIGIN_ANDROID) {
                    failure = "ERROR_ANDROID_IDENTITY";
                }
            }
        }
        JSObject result = response;
        String code = failure;
        getActivity().runOnUiThread(() -> finish(attempt, result, code));
    }

    private static boolean allows(AuthorizationResult.AuthorizedAccount account, String protocolFeature, String standardFeature) {
        return account.features == null || Arrays.asList(account.features).contains(protocolFeature) ||
            Arrays.asList(account.features).contains(standardFeature);
    }

    private void finish(Attempt attempt, JSObject result, String code) {
        if (active != attempt) return;
        active = null;
        if (attempt.launcher != null) attempt.launcher.unregister();
        attempt.scenario.close();
        if (result != null) attempt.call.resolve(result);
        else attempt.call.reject("Native wallet request did not complete.", code);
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

    private static String encode(byte[] value) {
        return Base64.encodeToString(value, Base64.NO_WRAP);
    }
}
