package org.privatedao.wallet;

import com.solana.mobilewalletadapter.clientlib.protocol.JsonRpc20Client.JsonRpc20RemoteException;
import com.solana.mobilewalletadapter.clientlib.scenario.LocalAssociationScenario.ConnectionFailedException;
import com.solana.mobilewalletadapter.common.ProtocolContract;

import org.junit.Test;

import java.io.IOException;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeoutException;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

public class NativeMobileWalletTest {
    @Test
    public void androidReturnOnlyCancelsBeforeTheAssociationHasAnOutcome() {
        CompletableFuture<String> association = new CompletableFuture<>();
        assertTrue(NativeMobileWallet.cancelOnActivityReturn(null));
        assertTrue(NativeMobileWallet.cancelOnActivityReturn(association));
        association.complete("encrypted");
        assertFalse(NativeMobileWallet.cancelOnActivityReturn(association));
        CompletableFuture<String> failed = new CompletableFuture<>();
        failed.completeExceptionally(new IOException("fixture handshake failure"));
        assertFalse(NativeMobileWallet.cancelOnActivityReturn(failed));
    }

    @Test
    public void staleCancelCannotCancelAnotherRequestEvenForTheSameWallet() {
        String wallet = "com.solflare.mobile";
        assertTrue(NativeMobileWallet.matchesCancel(wallet, "current", wallet, "current"));
        assertFalse(NativeMobileWallet.matchesCancel(wallet, "current", wallet, "previous"));
        assertFalse(NativeMobileWallet.matchesCancel(wallet, "current", "app.phantom", "current"));
        assertFalse(NativeMobileWallet.matchesCancel(wallet, "current", null, null));
    }

    @Test
    public void acceptsMainnetAtAnyArrayIndexAndRejectsUnsupportedChains() {
        assertTrue(NativeMobileWallet.mainnet(new String[]{"solana:devnet", "solana:mainnet"}, false));
        assertFalse(NativeMobileWallet.mainnet(new String[]{"solana:devnet", "solana:testnet"}, false));
        assertFalse(NativeMobileWallet.mainnet(new String[0], false));
        assertTrue(NativeMobileWallet.mainnet(new String[]{"mainnet-beta"}, true));
        assertFalse(NativeMobileWallet.mainnet(new String[]{"mainnet-beta"}, false));
    }

    @Test
    public void acceptsCanonicalPublicKeyWithOrWithoutTrailingBase64Padding() throws Exception {
        String address = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
        assertArrayEquals(new byte[32], NativeMobileWallet.decodeAddress(address));
        assertArrayEquals(new byte[32], NativeMobileWallet.decodeAddress(address.substring(0, 43)));
    }

    @Test
    public void explicitFeatureLimitsAreRespectedAtEveryArrayIndex() {
        String protocol = ProtocolContract.FEATURE_ID_SIGN_MESSAGES;
        String standard = "solana:signMessage";
        assertTrue(NativeMobileWallet.allows(null, protocol, standard));
        assertTrue(NativeMobileWallet.allows(new String[]{"solana:other", protocol}, protocol, standard));
        assertFalse(NativeMobileWallet.allows(new String[]{"solana:other"}, protocol, standard));
        assertFalse(NativeMobileWallet.allows(new String[0], protocol, standard));
    }

    @Test
    public void preservesAuthorizationIdentityAndTransportOutcomes() {
        assertEquals("ERROR_AUTHORIZATION_FAILED", remote(ProtocolContract.ERROR_AUTHORIZATION_FAILED));
        assertEquals("ERROR_ANDROID_IDENTITY", remote(ProtocolContract.ERROR_ATTEST_ORIGIN_ANDROID));
        assertEquals("ERROR_MWA_CHAIN", remote(ProtocolContract.ERROR_CLUSTER_NOT_SUPPORTED));
        assertEquals("ERROR_ASSOCIATION_CANCELLED", remote(ProtocolContract.ERROR_NOT_SIGNED));
        assertEquals("ERROR_SESSION_TIMEOUT", NativeMobileWallet.failureCode(new ExecutionException(new TimeoutException())));
        assertEquals("ERROR_SESSION_CLOSED", NativeMobileWallet.failureCode(new IOException("fixture")));
        assertEquals("ERROR_MWA_ASSOCIATION", NativeMobileWallet.failureCode(
            new ExecutionException(new ConnectionFailedException("fixture"))));
    }

    private static String remote(int code) {
        return NativeMobileWallet.failureCode(new ExecutionException(new JsonRpc20RemoteException(code, "fixture", null)));
    }
}
