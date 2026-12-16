package com.pdaowallet;

import java.util.Set;

final class DappBrowserVisibility {
    private static final Set<String> APPROVAL_METHODS = Set.of(
        "eth_requestAccounts", "eth_sendTransaction", "pdao_solana_connect",
        "personal_sign", "eth_signTypedData_v4", "wallet_switchEthereumChain",
        "pdao_solana_sign_message", "pdao_solana_sign_transaction",
        "pdao_solana_sign_and_send_transaction"
    );

    private DappBrowserVisibility() { }

    static boolean requiresApproval(String method) {
        return APPROVAL_METHODS.contains(method);
    }

    static boolean shouldHideBrowser(Iterable<String> pendingMethods) {
        for (String method : pendingMethods) {
            if (requiresApproval(method)) return true;
        }
        return false;
    }
}
