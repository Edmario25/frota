package br.com.apicesystem.motorista;

import com.getcapacitor.BridgeActivity;
import android.os.Bundle;
import android.view.WindowManager;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        // Plugins locais (não vêm do npm): precisam ser registrados antes do bridge.
        registerPlugin(OtimizacaoBateriaPlugin.class);
        registerPlugin(ScannerBeaconPlugin.class);
        super.onCreate(savedInstanceState);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
    }
}
