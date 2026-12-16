package com.pdaowallet;

/** Keeps native dApp bridge messages bound to the active top-level page origin. */
final class DappBrowserBridgePolicy {
    private DappBrowserBridgePolicy() { }

    static boolean acceptsMainFrameMessage(String registeredOrigin, String activeOrigin,
            String sourceOrigin, boolean isMainFrame) {
        return isMainFrame && registeredOrigin != null &&
            registeredOrigin.equals(activeOrigin) && registeredOrigin.equals(sourceOrigin);
    }
}
