package com.pdaowallet;

import android.app.Dialog;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.view.Window;
import android.view.WindowManager;
import android.view.inputmethod.InputMethodManager;
import android.content.Context;
import android.webkit.SslErrorHandler;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;

import androidx.annotation.NonNull;
import androidx.webkit.JavaScriptReplyProxy;
import androidx.webkit.ScriptHandler;
import androidx.webkit.WebMessageCompat;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewCompat.WebMessageListener;
import androidx.webkit.WebViewFeature;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Map;
import java.util.Set;
import java.util.UUID;

/** A separate, origin-scoped WebView for dApps. It never receives wallet secrets. */
@CapacitorPlugin(name = "NativeDappBrowser")
public final class NativeDappBrowser extends Plugin {
    private static final String BRIDGE_NAME = "pdaoDappBridge";
    private static final int MAX_MESSAGE_CHARS = 65_536;
    private static final int MAX_PENDING = 64;
    private static final long REQUEST_TIMEOUT_MS = 120_000L;
    private static final Handler MAIN = new Handler(Looper.getMainLooper());
    private static final Set<String> EVM_READ_METHODS = Set.of(
        "eth_blockNumber", "eth_call", "eth_estimateGas", "eth_feeHistory", "eth_gasPrice",
        "eth_getBalance", "eth_getBlockByHash", "eth_getBlockByNumber", "eth_getCode",
        "eth_getTransactionByHash", "eth_getTransactionCount", "eth_getTransactionReceipt",
        "eth_maxPriorityFeePerGas", "net_version"
    );
    private static final Set<String> WALLET_METHODS = Set.of(
        "eth_requestAccounts", "eth_sendTransaction", "personal_sign", "eth_signTypedData_v4", "wallet_switchEthereumChain",
        "pdao_solana_connect", "pdao_solana_sign_message",
        "pdao_solana_sign_transaction", "pdao_solana_sign_and_send_transaction"
    );
    private static final Set<String> EVM_CHAIN_IDS = Set.of("0x1", "0x2105", "0xa4b1", "0x1237", "0x13b2");

    private final Map<String, PendingRequest> pending = new HashMap<>();
    private Dialog dialog;
    private LinearLayout root;
    private EditText addressBar;
    private TextView status;
    private ProgressBar progress;
    private WebView webView;
    private String activeOrigin;
    private String activeUrl;
    private String selectedEvmChainId = "0x1";
    private String providerScript;
    private ScriptHandler scriptHandler;
    private boolean messageListenerInstalled;

    private static final class PendingRequest {
        final String clientId;
        final String origin;
        final String method;
        final JavaScriptReplyProxy replyProxy;
        final long createdAt;
        final Runnable timeout;

        PendingRequest(String clientId, String origin, String method, JavaScriptReplyProxy replyProxy, Runnable timeout) {
            this.clientId = clientId;
            this.origin = origin;
            this.method = method;
            this.replyProxy = replyProxy;
            this.createdAt = System.currentTimeMillis();
            this.timeout = timeout;
        }
    }

    @PluginMethod
    public void open(PluginCall call) {
        String value = call.getString("url", "");
        Uri uri = safeUri(value);
        if (uri == null) {
            call.reject("Enter a secure website address.", "invalid_url");
            return;
        }
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER) ||
            !WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            call.reject("Wallet connection is unavailable in this Android browser version.", "browser_feature_unavailable");
            return;
        }
        getActivity().runOnUiThread(() -> {
            closeBrowser(false);
            try {
                providerScript = readProviderScript();
                showBrowser(uri.toString());
                call.resolve();
            } catch (Exception error) {
                closeBrowser(false);
                call.reject("PDAO could not open the in-app browser.", "browser_open_failed");
            }
        });
    }

    @PluginMethod
    public void respond(PluginCall call) {
        String id = call.getString("id", "");
        String requestedChainId = call.getString("chainId");
        String chainId = requestedChainId == null ? null : requestedChainId.toLowerCase(java.util.Locale.ROOT);
        if (chainId != null && !EVM_CHAIN_IDS.contains(chainId)) {
            call.reject("This network is not available in PDAO Wallet.", "unsupported_network");
            return;
        }
        getActivity().runOnUiThread(() -> {
            PendingRequest request = pending.remove(id);
            if (request == null || webView == null || !request.origin.equals(activeOrigin) ||
                System.currentTimeMillis() - request.createdAt > REQUEST_TIMEOUT_MS) {
                updateBrowserVisibility();
                call.reject("This site request expired. Please try again.", "request_expired");
                return;
            }
            MAIN.removeCallbacks(request.timeout);
            JSObject reply = new JSObject();
            reply.put("id", request.clientId);
            if (call.getData().has("error")) reply.put("error", call.getObject("error", new JSObject()));
            else reply.put("result", call.getData().opt("result"));
            if (chainId != null) {
                selectedEvmChainId = chainId;
                configureOrigin(activeOrigin);
                reply.put("chainId", chainId);
            }
            deliverReply(request.replyProxy, reply);
            updateBrowserVisibility();
            call.resolve();
        });
    }

    @PluginMethod
    public void setNetwork(PluginCall call) {
        String requested = call.getString("chainId", "");
        String chainId = requested.toLowerCase(java.util.Locale.ROOT);
        if (!EVM_CHAIN_IDS.contains(chainId)) {
            call.reject("This network is not available in PDAO Wallet.", "unsupported_network");
            return;
        }
        getActivity().runOnUiThread(() -> {
            if (!chainId.equals(selectedEvmChainId)) {
                selectedEvmChainId = chainId;
                if (webView != null && activeOrigin != null) {
                    configureOrigin(activeOrigin);
                    webView.evaluateJavascript(
                        "window.__pdaoWalletSetChainId && window.__pdaoWalletSetChainId(" + JSONObject.quote(chainId) + ")",
                        null
                    );
                }
            }
            call.resolve();
        });
    }

    @PluginMethod
    public void close(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            closeBrowser(true);
            call.resolve();
        });
    }

    @Override
    protected void handleOnDestroy() {
        closeBrowser(false);
        super.handleOnDestroy();
    }

    private void showBrowser(String url) throws IOException {
        activeUrl = url;
        activeOrigin = safeOrigin(url);
        Context context = getContext();
        dialog = new Dialog(context);
        dialog.requestWindowFeature(Window.FEATURE_NO_TITLE);
        dialog.setCancelable(true);
        dialog.setOnCancelListener(ignored -> closeBrowser(true));

        root = new LinearLayout(context);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(Color.rgb(17, 14, 20));

        LinearLayout toolbar = new LinearLayout(context);
        toolbar.setGravity(Gravity.CENTER_VERTICAL);
        toolbar.setPadding(dp(12), dp(10), dp(12), dp(8));
        toolbar.setBackgroundColor(Color.rgb(24, 20, 28));
        addTool(toolbar, "‹", "Back", () -> { if (webView != null && webView.canGoBack()) webView.goBack(); });
        addressBar = new EditText(context);
        addressBar.setSingleLine(true);
        addressBar.setTextColor(Color.WHITE);
        addressBar.setHintTextColor(Color.rgb(173, 164, 178));
        addressBar.setHint("https://site.example");
        addressBar.setText(url);
        addressBar.setTextSize(13);
        addressBar.setSelectAllOnFocus(true);
        addressBar.setInputType(android.text.InputType.TYPE_CLASS_TEXT | android.text.InputType.TYPE_TEXT_VARIATION_URI);
        addressBar.setImeOptions(android.view.inputmethod.EditorInfo.IME_ACTION_GO);
        addressBar.setBackground(roundRect(Color.rgb(38, 32, 43), dp(9)));
        addressBar.setPadding(dp(12), dp(9), dp(12), dp(9));
        addressBar.setOnEditorActionListener((view, action, event) -> {
            if (action == android.view.inputmethod.EditorInfo.IME_ACTION_GO ||
                (event != null && event.getKeyCode() == KeyEvent.KEYCODE_ENTER)) {
                navigate(addressBar.getText().toString());
                ((InputMethodManager) context.getSystemService(Context.INPUT_METHOD_SERVICE)).hideSoftInputFromWindow(addressBar.getWindowToken(), 0);
                addressBar.clearFocus();
                return true;
            }
            return false;
        });
        toolbar.addView(addressBar, new LinearLayout.LayoutParams(0, dp(42), 1f));
        addTool(toolbar, "↻", "Reload", () -> { if (webView != null) webView.reload(); });
        addTool(toolbar, "×", "Close browser", () -> closeBrowser(true));
        root.addView(toolbar, new LinearLayout.LayoutParams(-1, -2));

        status = new TextView(context);
        status.setTextColor(Color.rgb(239, 181, 193));
        status.setTextSize(12);
        status.setPadding(dp(14), dp(2), dp(14), dp(4));
        root.addView(status, new LinearLayout.LayoutParams(-1, -2));

        progress = new ProgressBar(context, null, android.R.attr.progressBarStyleHorizontal);
        progress.setMax(100);
        progress.setIndeterminate(false);
        root.addView(progress, new LinearLayout.LayoutParams(-1, dp(2)));

        webView = new WebView(context);
        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setSupportMultipleWindows(false);
        settings.setJavaScriptCanOpenWindowsAutomatically(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setSafeBrowsingEnabled(true);
        webView.setBackgroundColor(Color.rgb(17, 14, 20));
        android.webkit.CookieManager.getInstance().setAcceptThirdPartyCookies(webView, false);

        configureOrigin(activeOrigin);
        webView.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return !isSecureUrl(request.getUrl().toString());
            }

            @Override public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
                super.onPageStarted(view, url, favicon);
                // A new document ends the old document's approval lifetime even
                // when its origin is unchanged (including reload/back/forward).
                clearPending("The page changed before your request was approved.", true);
                String nextOrigin = safeOrigin(url);
                if (nextOrigin == null) {
                    view.stopLoading();
                    setStatus("Only secure websites can be opened.");
                    return;
                }
                if (!nextOrigin.equals(activeOrigin)) {
                    configureOrigin(nextOrigin);
                    activeUrl = url;
                    view.post(() -> view.loadUrl(url));
                    return;
                }
                activeUrl = url;
                if (addressBar != null && !addressBar.hasFocus()) addressBar.setText(url);
                setStatus("Wallet requests are reviewed by PDAO before signing.");
                if (progress != null) progress.setVisibility(View.VISIBLE);
            }

            @Override public void onPageCommitVisible(WebView view, String url) {
                super.onPageCommitVisible(view, url);
                if (progress != null) progress.setVisibility(View.GONE);
            }

            @Override public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                super.onReceivedError(view, request, error);
                if (request.isForMainFrame()) setStatus("This page could not be loaded. Check the address and try again.");
            }

            @Override public void onReceivedSslError(WebView view, SslErrorHandler handler, android.net.http.SslError error) {
                handler.cancel();
                setStatus("This site’s security certificate could not be verified.");
            }
        });
        root.addView(webView, new LinearLayout.LayoutParams(-1, 0, 1f));
        dialog.setContentView(root);
        dialog.setOnKeyListener((ignored, keyCode, event) -> {
            if (keyCode == KeyEvent.KEYCODE_BACK && event.getAction() == KeyEvent.ACTION_UP) {
                if (webView != null && webView.canGoBack()) webView.goBack();
                else closeBrowser(true);
                return true;
            }
            return false;
        });
        dialog.show();
        Window window = dialog.getWindow();
        if (window != null) {
            window.setLayout(WindowManager.LayoutParams.MATCH_PARENT, WindowManager.LayoutParams.MATCH_PARENT);
            window.setBackgroundDrawableResource(android.R.color.transparent);
            window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE);
        }
        webView.loadUrl(url);
    }

    private void configureOrigin(String origin) {
        if (webView == null || origin == null) return;
        // A chain change only updates the next document's initialization script.
        // Replacing a live same-origin listener invalidates its reply proxies.
        if (messageListenerInstalled && origin.equals(activeOrigin)) {
            configureProviderScript(origin);
            return;
        }
        if (messageListenerInstalled) {
            try { WebViewCompat.removeWebMessageListener(webView, BRIDGE_NAME); }
            catch (RuntimeException ignored) { }
            messageListenerInstalled = false;
        }
        activeOrigin = origin;
        Set<String> origins = Set.of(origin);
        WebViewCompat.addWebMessageListener(webView, BRIDGE_NAME, origins, new WebMessageListener() {
            @Override public void onPostMessage(@NonNull WebView view, @NonNull WebMessageCompat message,
                    @NonNull Uri sourceOrigin, boolean isMainFrame, @NonNull JavaScriptReplyProxy replyProxy) {
                if (!DappBrowserBridgePolicy.acceptsMainFrameMessage(
                    origin, activeOrigin, safeOrigin(sourceOrigin.toString()), isMainFrame)) return;
                acceptRequest(message.getData(), origin, replyProxy);
            }
        });
        messageListenerInstalled = true;
        configureProviderScript(origin);
    }

    private void configureProviderScript(String origin) {
        if (scriptHandler != null) {
            try { scriptHandler.remove(); }
            catch (RuntimeException ignored) { }
            scriptHandler = null;
        }
        String initialNetwork = "Object.defineProperty(window, '__pdaoInitialEvmChainId', {value: " +
            JSONObject.quote(selectedEvmChainId) + ", configurable: false});\n";
        scriptHandler = WebViewCompat.addDocumentStartJavaScript(webView, initialNetwork + providerScript, Set.of(origin));
    }

    private void acceptRequest(String raw, String origin, JavaScriptReplyProxy replyProxy) {
        if (raw == null || raw.length() > MAX_MESSAGE_CHARS || !origin.equals(activeOrigin)) return;
        try {
            JSONObject value = new JSONObject(raw);
            if (!"request".equals(value.optString("type")) || !value.has("id") || !value.has("method")) return;
            String clientId = value.optString("id", "");
            String method = value.optString("method", "");
            if (!clientId.matches("[a-f0-9-]{36}") || method.length() < 1 || method.length() > 80) return;
            for (PendingRequest request : pending.values()) {
                if (request.clientId.equals(clientId)) {
                    sendError(replyProxy, clientId, -32600, "This website request identifier is already in use.");
                    return;
                }
            }
            if (pending.size() >= MAX_PENDING) {
                sendError(replyProxy, clientId, -32005, "Too many website requests are waiting for review.");
                return;
            }
            Object params = value.opt("params");
            if (!(params instanceof org.json.JSONArray) || params.toString().length() > MAX_MESSAGE_CHARS) return;
            if (!WALLET_METHODS.contains(method) && !EVM_READ_METHODS.contains(method)) {
                sendError(replyProxy, clientId, 4200, "This wallet does not support that website request.");
                return;
            }
            // Page-chosen IDs are only transport correlation IDs. A new native
            // ID prevents a late approval from completing a later request that
            // reused a page ID after navigation or cancellation.
            String id = UUID.randomUUID().toString();
            Runnable timeout = () -> {
                PendingRequest expired = pending.remove(id);
                if (expired == null) return;
                sendError(expired.replyProxy, expired.clientId, 4001, "This website request expired. Please try again.");
                JSObject cancelled = new JSObject();
                cancelled.put("id", id);
                cancelled.put("origin", expired.origin);
                cancelled.put("reason", "The website request expired.");
                notifyListeners("requestCancelled", cancelled);
                updateBrowserVisibility();
            };
            pending.put(id, new PendingRequest(clientId, origin, method, replyProxy, timeout));
            MAIN.postDelayed(timeout, REQUEST_TIMEOUT_MS);
            JSObject event = new JSObject();
            event.put("id", id);
            event.put("origin", origin);
            event.put("method", method);
            event.put("params", params);
            notifyListeners("request", event);
            updateBrowserVisibility();
        } catch (JSONException ignored) {
            // Malformed page input is silently ignored and never reaches a signer.
        }
    }

    private void updateBrowserVisibility() {
        if (dialog == null) return;
        java.util.ArrayList<String> methods = new java.util.ArrayList<>(pending.size());
        for (PendingRequest request : pending.values()) methods.add(request.method);
        if (DappBrowserVisibility.shouldHideBrowser(methods)) {
            if (dialog.isShowing()) dialog.hide();
        } else if (!dialog.isShowing()) {
            dialog.show();
        }
    }

    private void navigate(String value) {
        Uri uri = safeUri(value);
        if (uri == null) {
            setStatus("Enter a secure https:// website address.");
            return;
        }
        clearPending("The page changed before your request was approved.", true);
        activeUrl = uri.toString();
        if (addressBar != null) addressBar.setText(activeUrl);
        if (progress != null) progress.setVisibility(View.VISIBLE);
        if (!safeOrigin(uri.toString()).equals(activeOrigin)) configureOrigin(safeOrigin(uri.toString()));
        if (webView != null) webView.loadUrl(activeUrl);
    }

    private void closeBrowser(boolean notify) {
        clearPending("The in-app browser was closed.", false);
        if (dialog != null) {
            dialog.setOnCancelListener(null);
            if (dialog.isShowing()) dialog.dismiss();
        }
        if (webView != null) {
            try {
                if (messageListenerInstalled) WebViewCompat.removeWebMessageListener(webView, BRIDGE_NAME);
                if (scriptHandler != null) scriptHandler.remove();
                webView.stopLoading();
                webView.loadUrl("about:blank");
                webView.removeAllViews();
                webView.destroy();
            } catch (RuntimeException ignored) { }
        }
        webView = null;
        dialog = null;
        root = null;
        addressBar = null;
        status = null;
        progress = null;
        activeOrigin = null;
        activeUrl = null;
        providerScript = null;
        scriptHandler = null;
        messageListenerInstalled = false;
        if (notify) notifyListeners("closed", new JSObject());
    }

    private void clearPending(String reason, boolean restoreBrowser) {
        for (Map.Entry<String, PendingRequest> entry : pending.entrySet()) {
            MAIN.removeCallbacks(entry.getValue().timeout);
            JSObject event = new JSObject();
            event.put("id", entry.getKey());
            event.put("origin", entry.getValue().origin);
            event.put("reason", reason);
            notifyListeners("requestCancelled", event);
        }
        pending.clear();
        if (restoreBrowser) updateBrowserVisibility();
    }

    private void sendError(JavaScriptReplyProxy replyProxy, String id, int code, String message) {
        JSObject error = new JSObject();
        error.put("code", code);
        error.put("message", message);
        JSObject reply = new JSObject();
        reply.put("id", id);
        reply.put("error", error);
        deliverReply(replyProxy, reply);
    }

    private void deliverReply(JavaScriptReplyProxy replyProxy, JSObject reply) {
        // Android binds this channel to the sending frame's injected object.
        // Never evaluate an approval response in whichever document is current.
        replyProxy.postMessage(reply.toString());
    }

    private void addTool(LinearLayout toolbar, String glyph, String description, Runnable action) {
        TextView button = new TextView(getContext());
        button.setText(glyph);
        button.setContentDescription(description);
        button.setTextColor(Color.WHITE);
        button.setTextSize(23);
        button.setGravity(Gravity.CENTER);
        button.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        button.setBackground(roundRect(Color.rgb(38, 32, 43), dp(10)));
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(dp(40), dp(42));
        params.setMargins(dp(3), 0, dp(3), 0);
        toolbar.addView(button, params);
        button.setOnClickListener(view -> action.run());
    }

    private void setStatus(String value) {
        if (status != null) status.setText(value);
    }

    private int dp(float value) { return Math.round(value * getContext().getResources().getDisplayMetrics().density); }

    private GradientDrawable roundRect(int color, int radius) {
        GradientDrawable shape = new GradientDrawable();
        shape.setColor(color);
        shape.setCornerRadius(radius);
        return shape;
    }

    private static boolean isSecureUrl(String value) { return safeUri(value) != null; }

    private static Uri safeUri(String value) {
        if (value == null || value.length() > 2048) return null;
        String input = value.trim();
        if (!input.matches("(?i)^https://.+")) return null;
        try {
            Uri uri = Uri.parse(input);
            if (!"https".equalsIgnoreCase(uri.getScheme()) || uri.getHost() == null ||
                uri.getUserInfo() != null || uri.getPort() == 0 || uri.getPort() > 65535) return null;
            return uri;
        } catch (RuntimeException ignored) { return null; }
    }

    private static String safeOrigin(String value) {
        Uri uri = safeUri(value);
        if (uri == null) return null;
        String host = uri.getHost().toLowerCase(java.util.Locale.ROOT);
        int port = uri.getPort();
        return "https://" + host + (port > 0 && port != 443 ? ":" + port : "");
    }

    private String readProviderScript() throws IOException {
        try (InputStream input = getContext().getAssets().open("pdao-dapp-provider.js");
             ByteArrayOutputStream output = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[4096];
            int size;
            while ((size = input.read(buffer)) != -1) {
                output.write(buffer, 0, size);
                if (output.size() > MAX_MESSAGE_CHARS * 2) throw new IOException("Provider script is too large.");
            }
            return output.toString(StandardCharsets.UTF_8.name());
        }
    }
}
