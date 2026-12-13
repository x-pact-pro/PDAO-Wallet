package com.pdaowallet;

import android.os.Bundle;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(NativeMobileWallet.class);
        registerPlugin(NativeWalletConnectHandoff.class);
        registerPlugin(NativeDappBrowser.class);
        super.onCreate(savedInstanceState);
    }
}
