package br.com.apicesystem.motorista;

import android.bluetooth.le.BluetoothLeScanner;
import android.bluetooth.le.ScanResult;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.os.Build;

import java.util.ArrayList;

/**
 * Recebe do Android os anúncios dos beacons da frota (scan com PendingIntent),
 * mesmo com o app fechado. O trabalho (GPS, envio) roda fora da thread
 * principal com goAsync — ver BeaconSegundoPlano.
 */
public class BeaconReceiver extends BroadcastReceiver {

    static final String ACAO = "br.com.apicesystem.motorista.BEACON_VISTO";

    @Override
    public void onReceive(Context context, Intent intent) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        if (intent == null || !ACAO.equals(intent.getAction())) return;
        Context app = context.getApplicationContext();
        if (!BeaconSegundoPlano.ativo(app)) return;
        if (intent.getIntExtra(BluetoothLeScanner.EXTRA_ERROR_CODE, -1) != -1) return;
        ArrayList<ScanResult> resultados = intent.getParcelableArrayListExtra(BluetoothLeScanner.EXTRA_LIST_SCAN_RESULT);
        if (resultados == null || resultados.isEmpty()) return;

        final PendingResult pendente = goAsync();
        new Thread(() -> {
            try {
                BeaconSegundoPlano.processar(app, resultados);
            } catch (Exception ignorado) {
                // Nunca derrubar o app por um avistamento.
            } finally {
                pendente.finish();
            }
        }, "beacon-frota").start();
    }
}
