package org.privatedao.wallet.mobile;

import android.app.Activity;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.webkit.CookieManager;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.webkit.MimeTypeMap;
import android.view.WindowManager;
import java.io.FileNotFoundException;
import java.io.InputStream;
import java.util.Collections;
import org.json.JSONObject;

public final class MainActivity extends Activity {
    private static final String LOCAL_HOST = "appassets.androidplatform.net";
    private static final String START_URL = "https://" + LOCAL_HOST + "/assets/index.html";
    private WebView walletView;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        getWindow().setFlags(WindowManager.LayoutParams.FLAG_SECURE, WindowManager.LayoutParams.FLAG_SECURE);
        walletView = new WebView(this);
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG);
        WebSettings settings = walletView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setJavaScriptCanOpenWindowsAutomatically(false);
        CookieManager.getInstance().setAcceptThirdPartyCookies(walletView, false);
        walletView.setWebViewClient(new WebViewClient() {
            @Override public void onPageFinished(WebView view, String url) {
                if (START_URL.equals(url)) dispatchAuthCallback(getIntent());
            }
            @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (!LOCAL_HOST.equals(uri.getHost())) return null;
                String path = uri.getPath();
                if (path == null || path.contains("..") || path.contains("\\")) return notFound();
                if ("/".equals(path)) path = "/assets/index.html";
                else if (!path.startsWith("/assets/")) path = "/" + path.substring(1);
                try {
                    InputStream stream = getAssets().open(path.substring(1));
                    String extension = MimeTypeMap.getFileExtensionFromUrl(path);
                    String mime = MimeTypeMap.getSingleton().getMimeTypeFromExtension(extension);
                    if (mime == null) mime = "application/octet-stream";
                    return new WebResourceResponse(mime, "UTF-8", 200, "OK", Collections.emptyMap(), stream);
                } catch (FileNotFoundException missing) {
                    return notFound();
                } catch (java.io.IOException failure) {
                    return notFound();
                }
            }
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri destination = request.getUrl();
                if ("https".equals(destination.getScheme()) && LOCAL_HOST.equals(destination.getHost())) return false;
                if (request.isForMainFrame() && "https".equals(destination.getScheme())) {
                    try { startActivity(new Intent(Intent.ACTION_VIEW, destination).addCategory(Intent.CATEGORY_BROWSABLE)); }
                    catch (android.content.ActivityNotFoundException ignored) { }
                }
                return true;
            }
        });
        setContentView(walletView);
        walletView.loadUrl(START_URL);
    }

    private static WebResourceResponse notFound() {
        return new WebResourceResponse("text/plain", "UTF-8", 404, "Not Found", Collections.emptyMap(),
            new java.io.ByteArrayInputStream(new byte[0]));
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        dispatchAuthCallback(intent);
    }

    private void dispatchAuthCallback(Intent intent) {
        Uri callback = intent.getData();
        if (callback == null || !"org.privatedao.wallet.mobile".equals(callback.getScheme())
            || !"auth".equals(callback.getHost()) || !"/callback".equals(callback.getPath())) return;
        if (walletView.getUrl() == null || !walletView.getUrl().startsWith(START_URL)) return;
        String encoded = JSONObject.quote(callback.toString());
        walletView.evaluateJavascript("window.dispatchEvent(new CustomEvent('pdao:auth-callback',{detail:" + encoded + "}))", null);
        setIntent(new Intent());
    }

    @Override public void onBackPressed() {
        if (walletView.canGoBack()) walletView.goBack(); else super.onBackPressed();
    }

    @Override protected void onDestroy() {
        walletView.destroy();
        super.onDestroy();
    }
}
