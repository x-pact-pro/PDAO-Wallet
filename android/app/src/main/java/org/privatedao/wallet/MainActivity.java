package org.privatedao.wallet;

import android.os.Bundle;
import android.content.Intent;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(NativeMobileWallet.class);
        registerPlugin(PdaoVoice.class);
        registerPlugin(PdaoConversation.class);
        super.onCreate(savedInstanceState);
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (PdaoVoice.ownsRequest(requestCode) && getBridge() != null) {
            com.getcapacitor.PluginHandle handle = getBridge().getPlugin("PdaoVoice");
            if (handle != null && handle.getInstance() instanceof PdaoVoice voice) {
                voice.receiveRecognition(requestCode, resultCode, data);
                return;
            }
        }
        super.onActivityResult(requestCode, resultCode, data);
    }
}
