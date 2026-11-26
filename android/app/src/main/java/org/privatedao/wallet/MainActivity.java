package org.privatedao.wallet;

import android.os.Bundle;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(NativeMobileWallet.class);
        registerPlugin(NativeWalletConnectHandoff.class);
        super.onCreate(savedInstanceState);
    }
}
