package com.pdaowallet;

import org.junit.Test;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

public class DappBrowserBridgePolicyTest {
    private static final String ORIGIN = "https://dapp.example";

    @Test
    public void acceptsOnlyTheActiveTopLevelDocumentFromTheRegisteredOrigin() {
        assertTrue(DappBrowserBridgePolicy.acceptsMainFrameMessage(ORIGIN, ORIGIN, ORIGIN, true));
    }

    @Test
    public void rejectsSameOriginIframeMessages() {
        assertFalse(DappBrowserBridgePolicy.acceptsMainFrameMessage(ORIGIN, ORIGIN, ORIGIN, false));
    }

    @Test
    public void rejectsMessagesFromAnotherOrigin() {
        assertFalse(DappBrowserBridgePolicy.acceptsMainFrameMessage(
            ORIGIN, ORIGIN, "https://attacker.example", true));
    }

    @Test
    public void rejectsMessagesAfterTheActiveOriginChanges() {
        assertFalse(DappBrowserBridgePolicy.acceptsMainFrameMessage(
            ORIGIN, "https://other.example", ORIGIN, true));
    }

    @Test
    public void rejectsMissingOrigins() {
        assertFalse(DappBrowserBridgePolicy.acceptsMainFrameMessage(null, ORIGIN, ORIGIN, true));
        assertFalse(DappBrowserBridgePolicy.acceptsMainFrameMessage(ORIGIN, null, ORIGIN, true));
        assertFalse(DappBrowserBridgePolicy.acceptsMainFrameMessage(ORIGIN, ORIGIN, null, true));
    }
}
