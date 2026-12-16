package com.pdaowallet;

import org.junit.Test;

import java.util.Arrays;
import java.util.Collections;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

public class DappBrowserVisibilityTest {
    @Test
    public void showsBrowserWhenNoApprovalIsPending() {
        assertFalse(DappBrowserVisibility.shouldHideBrowser(Collections.emptyList()));
        assertFalse(DappBrowserVisibility.shouldHideBrowser(Arrays.asList("eth_chainId", "eth_getBalance")));
    }

    @Test
    public void keepsBrowserHiddenUntilEveryQueuedApprovalFinishes() {
        assertTrue(DappBrowserVisibility.shouldHideBrowser(Arrays.asList("eth_sendTransaction", "personal_sign")));
        assertTrue(DappBrowserVisibility.shouldHideBrowser(Collections.singletonList("personal_sign")));
        assertFalse(DappBrowserVisibility.shouldHideBrowser(Collections.emptyList()));
    }

    @Test
    public void hidesBrowserForEverySigningAndConnectionMethod() {
        for (String method : Arrays.asList(
            "eth_requestAccounts", "eth_sendTransaction", "pdao_solana_connect",
            "personal_sign", "eth_signTypedData_v4", "wallet_switchEthereumChain",
            "pdao_solana_sign_message", "pdao_solana_sign_transaction",
            "pdao_solana_sign_and_send_transaction")) {
            assertTrue("Expected approval method: " + method, DappBrowserVisibility.requiresApproval(method));
        }
    }
}
