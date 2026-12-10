package br.com.apicesystem.motorista;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/**
 * O scan com PendingIntent não sobrevive a reiniciar o celular nem a atualizar
 * o app: liga de novo se estava ativo (sem jornada aberta, beacons da frota).
 */
public class BeaconBootReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        String acao = intent != null ? intent.getAction() : null;
        if (Intent.ACTION_BOOT_COMPLETED.equals(acao) || Intent.ACTION_MY_PACKAGE_REPLACED.equals(acao)) {
            BeaconSegundoPlano.religar(context.getApplicationContext());
        }
    }
}
