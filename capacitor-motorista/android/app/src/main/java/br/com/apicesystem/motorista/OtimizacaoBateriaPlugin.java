package br.com.apicesystem.motorista;

import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.PowerManager;
import android.provider.Settings;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Economia de bateria agressiva (Xiaomi, Samsung, Motorola) encerra o serviço
 * de GPS da jornada. Este plugin verifica se o app está fora da otimização e
 * abre o pedido do sistema para liberar. Usado em src/lib/rastreamento/coletor.ts.
 */
@CapacitorPlugin(name = "OtimizacaoBateria")
public class OtimizacaoBateriaPlugin extends Plugin {

    @PluginMethod
    public void verificar(PluginCall call) {
        JSObject r = new JSObject();
        r.put("ignorando", ignorando());
        call.resolve(r);
    }

    @PluginMethod
    public void solicitar(PluginCall call) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M || ignorando()) {
            call.resolve();
            return;
        }
        String pacote = getContext().getPackageName();
        try {
            Intent pedido = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS);
            pedido.setData(Uri.parse("package:" + pacote));
            pedido.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(pedido);
        } catch (Exception e) {
            // Alguns fabricantes bloqueiam o pedido direto: abre a lista geral.
            Intent lista = new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS);
            lista.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(lista);
        }
        call.resolve();
    }

    private boolean ignorando() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return true;
        PowerManager pm = (PowerManager) getContext().getSystemService(Context.POWER_SERVICE);
        return pm != null && pm.isIgnoringBatteryOptimizations(getContext().getPackageName());
    }
}
