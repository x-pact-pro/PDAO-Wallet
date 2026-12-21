package com.pdaowallet;

import android.graphics.Bitmap;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import androidx.test.core.app.ActivityScenario;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import com.getcapacitor.JSObject;
import com.getcapacitor.PluginCall;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;
import java.io.ByteArrayInputStream;
import java.lang.reflect.Field;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import static org.junit.Assert.*;

/** Real WebView/native bridge tests. All HTTPS responses are local fixtures.
 * No wallet is created, imported, signed, funded, or connected to an RPC.
 * This is transport/lifecycle instrumentation, not production signed-APK E2E.
 */
@RunWith(AndroidJUnit4.class)
public class NativeDappNavigationTest {
    private static final String ORIGIN = "https://dapp.pdao.test";
    private static final String CLIENT_ID = "11111111-1111-4111-8111-111111111111";
    private ActivityScenario<MainActivity> scenario;
    private NativeDappBrowser plugin;
    private WebView view;
    private CaptureCall requests;
    private CaptureCall cancellations;

    private static final class CaptureCall extends PluginCall {
        final BlockingQueue<JSObject> events = new LinkedBlockingQueue<>();
        volatile String errorCode;
        volatile boolean resolved;
        CaptureCall(String method, JSObject data) {
            super(null, "NativeDappBrowser", java.util.UUID.randomUUID().toString(), method, data);
        }
        @Override public void resolve() { resolved = true; }
        @Override public void resolve(JSObject data) { events.add(data); resolved = true; }
        @Override public void reject(String message, String code, Exception error, JSObject data) { errorCode = code; }
    }

    private static JSObject data(String key, Object value) {
        JSObject result = new JSObject(); result.put(key, value); return result;
    }
    private static void ui(Runnable action) {
        InstrumentationRegistry.getInstrumentation().runOnMainSync(action);
    }
    private String js(String script) throws Exception {
        BlockingQueue<String> result = new LinkedBlockingQueue<>();
        ui(() -> view.evaluateJavascript(script, result::add));
        String value = result.poll(10, TimeUnit.SECONDS);
        assertNotNull("WebView JavaScript did not finish", value);
        return value;
    }
    private void ready(String url) throws Exception {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(20);
        while (System.nanoTime() < deadline) {
            if ("true".equals(js("location.href === " + JSONObject.quote(url) +
                    " && window.fixtureReady === true && !!window.ethereum && !!window.solana"))) return;
            Thread.sleep(100);
        }
        fail("Fixture document/provider did not become ready: " + url);
    }
    private JSObject take(CaptureCall call) throws Exception {
        JSObject event = call.events.poll(10, TimeUnit.SECONDS);
        assertNotNull("Expected a native bridge event", event); return event;
    }
    private void reply(String id, Object result) {
        reply(id, result, null);
    }
    private void reply(String id, Object result, String chainId) {
        JSObject payload = data("id", id); payload.put("result", result);
        if (chainId != null) payload.put("chainId", chainId);
        CaptureCall call = new CaptureCall("respond", payload);
        ui(() -> plugin.respond(call));
        assertNull("Current request unexpectedly rejected", call.errorCode);
        assertTrue(call.resolved);
    }
    private CaptureCall staleReply(String id) {
        JSObject payload = data("id", id); payload.put("result", "stale-result");
        CaptureCall call = new CaptureCall("respond", payload);
        ui(() -> plugin.respond(call)); return call;
    }
    private JSObject requestRaw() throws Exception {
        js("window.rawReplies=[]; pdaoDappBridge.onmessage=e=>rawReplies.push(JSON.parse(e.data));" +
           "pdaoDappBridge.postMessage(JSON.stringify({type:'request',id:'" + CLIENT_ID +
           "',method:'eth_requestAccounts',params:[]})); true");
        JSObject event = take(requests);
        assertEquals("eth_requestAccounts", event.getString("method"));
        assertEquals(ORIGIN, event.getString("origin"));
        return event;
    }

    @Before public void openFixture() throws Exception {
        scenario = ActivityScenario.launch(MainActivity.class);
        AtomicReference<Exception> failure = new AtomicReference<>();
        scenario.onActivity(activity -> {
            try {
                plugin = (NativeDappBrowser) activity.getBridge().getPlugin("NativeDappBrowser").getInstance();
                requests = new CaptureCall("addListener", data("eventName", "request"));
                cancellations = new CaptureCall("addListener", data("eventName", "requestCancelled"));
                plugin.addListener(requests); plugin.addListener(cancellations);
                CaptureCall open = new CaptureCall("open", data("url", ORIGIN + "/initial"));
                plugin.open(open);
                assertNull(open.errorCode); assertTrue(open.resolved);
                Field field = NativeDappBrowser.class.getDeclaredField("webView");
                field.setAccessible(true); view = (WebView) field.get(plugin);
                view.stopLoading();
                WebViewClient product = view.getWebViewClient();
                view.setWebViewClient(new WebViewClient() {
                    @Override public WebResourceResponse shouldInterceptRequest(WebView web, WebResourceRequest request) {
                        String html = "<!doctype html><meta charset=utf-8><title>PDAO local dApp fixture</title>" +
                            "<script>window.fixtureReady=true;</script><p>Local fixture</p>";
                        // No external requests: every resource is served from memory.
                        return new WebResourceResponse("text/html", "UTF-8",
                            new ByteArrayInputStream(html.getBytes(StandardCharsets.UTF_8)));
                    }
                    @Override public boolean shouldOverrideUrlLoading(WebView web, WebResourceRequest request) {
                        return product.shouldOverrideUrlLoading(web, request);
                    }
                    @Override public void onPageStarted(WebView web, String url, Bitmap icon) {
                        product.onPageStarted(web, url, icon);
                    }
                    @Override public void onPageCommitVisible(WebView web, String url) {
                        product.onPageCommitVisible(web, url);
                    }
                });
                view.loadUrl(ORIGIN + "/first");
            } catch (Exception error) { failure.set(error); }
        });
        if (failure.get() != null) throw failure.get();
        ready(ORIGIN + "/first");
    }

    @After public void closeFixture() {
        if (plugin != null) ui(() -> plugin.close(new CaptureCall("close", new JSObject())));
        if (scenario != null) scenario.close();
    }

    @Test public void providerConnectionAndRejectionUseRealReplyChannel() throws Exception {
        js("window.outcome='waiting'; ethereum.request({method:'eth_requestAccounts'}).then(v=>outcome=v[0]); true");
        JSObject event = take(requests);
        // The React approval route includes chainId, which reconfigures the
        // native injection for later documents before delivering this reply.
        reply(event.getString("id"), new JSONArray().put("0x1111111111111111111111111111111111111111"), "0x2105");
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(10);
        while ("\"waiting\"".equals(js("outcome")) && System.nanoTime() < deadline) Thread.sleep(100);
        assertEquals("\"0x1111111111111111111111111111111111111111\"", js("outcome"));
        assertEquals("\"0x2105\"", js("ethereum.chainId"));
        js("window.rejection=0; solana.connect().catch(e=>rejection=e.code); true");
        JSObject solana = take(requests);
        assertEquals("pdao_solana_connect", solana.getString("method"));
        CaptureCall network = new CaptureCall("setNetwork", data("chainId", "0xa4b1"));
        ui(() -> plugin.setNetwork(network));
        assertNull(network.errorCode); assertTrue(network.resolved);
        assertEquals("\"0xa4b1\"", js("ethereum.chainId"));
        JSObject payload = data("id", solana.getString("id"));
        JSObject error = data("code", 4001); error.put("message", "Rejected by fixture reviewer"); payload.put("error", error);
        CaptureCall call = new CaptureCall("respond", payload);
        ui(() -> plugin.respond(call)); assertTrue(call.resolved);
        deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(10);
        while ("0".equals(js("rejection")) && System.nanoTime() < deadline) Thread.sleep(100);
        assertEquals("4001", js("rejection"));
        js("location.href='/next-network'; true"); ready(ORIGIN + "/next-network");
        assertEquals("\"0xa4b1\"", js("ethereum.chainId"));
    }

    @Test public void sameOriginNavigationCancelsTheOldApproval() throws Exception {
        JSObject old = requestRaw();
        js("location.href='/second'; true"); ready(ORIGIN + "/second");
        assertEquals(old.getString("id"), take(cancellations).getString("id"));
        assertEquals("request_expired", staleReply(old.getString("id")).errorCode);
    }

    @Test public void reloadCancelsTheOldApproval() throws Exception {
        JSObject old = requestRaw(); js("location.reload(); true");
        assertEquals(old.getString("id"), take(cancellations).getString("id"));
        ready(ORIGIN + "/first");
        assertEquals("request_expired", staleReply(old.getString("id")).errorCode);
    }

    @Test public void repeatedPageIdCannotConsumeANewerApproval() throws Exception {
        JSObject old = requestRaw();
        js("location.href='/second'; true"); ready(ORIGIN + "/second");
        JSObject current = requestRaw();
        assertNotEquals("Native approval IDs must not be page-controlled", old.getString("id"), current.getString("id"));
        assertEquals("request_expired", staleReply(old.getString("id")).errorCode);
        assertEquals("[]", js("JSON.stringify(rawReplies)").replace("\"[]\"", "[]"));
        reply(current.getString("id"), "current-result");
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(10);
        while ("0".equals(js("rawReplies.length")) && System.nanoTime() < deadline) Thread.sleep(100);
        assertEquals("1", js("rawReplies.length"));
        assertEquals(JSONObject.quote(CLIENT_ID), js("rawReplies[0].id"));
        assertEquals("\"current-result\"", js("rawReplies[0].result"));
    }

    @Test public void crossOriginNavigationCancelsTheOldApproval() throws Exception {
        JSObject old = requestRaw();
        js("location.href='https://other.pdao.test/second'; true");
        assertEquals(old.getString("id"), take(cancellations).getString("id"));
        ready("https://other.pdao.test/second");
        assertEquals("request_expired", staleReply(old.getString("id")).errorCode);
    }

    @Test public void fragmentNavigationPreservesTheSameDocumentRequest() throws Exception {
        JSObject current = requestRaw();
        js("location.hash='section'; true"); ready(ORIGIN + "/first#section");
        assertNull(cancellations.events.poll(400, TimeUnit.MILLISECONDS));
        reply(current.getString("id"), "same-document-result");
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(10);
        while ("0".equals(js("rawReplies.length")) && System.nanoTime() < deadline) Thread.sleep(100);
        assertEquals("\"same-document-result\"", js("rawReplies[0].result"));
    }

    @Test public void closingBrowserCancelsPendingApproval() throws Exception {
        JSObject old = requestRaw();
        ui(() -> plugin.close(new CaptureCall("close", new JSObject())));
        assertEquals(old.getString("id"), take(cancellations).getString("id"));
        assertEquals("request_expired", staleReply(old.getString("id")).errorCode);
    }
}
