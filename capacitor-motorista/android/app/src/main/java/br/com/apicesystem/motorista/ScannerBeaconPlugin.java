package br.com.apicesystem.motorista;

import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothManager;
import android.bluetooth.le.BluetoothLeScanner;
import android.bluetooth.le.ScanCallback;
import android.bluetooth.le.ScanFilter;
import android.bluetooth.le.ScanResult;
import android.bluetooth.le.ScanSettings;
import android.content.Context;
import android.os.ParcelUuid;
import android.util.SparseArray;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.util.ArrayList;
import java.util.List;

import org.json.JSONObject;

/**
 * Scan do beacon do veículo COM FILTRO no próprio Android.
 *
 * O Android (8.1+) não entrega scan sem filtro com a tela apagada. O plugin
 * bluetooth-le só filtra por serviço/nome, o que serve para Eddystone mas não
 * para iBeacon (que não anuncia serviço). Aqui o filtro é montado do jeito que
 * cada formato precisa, e o scan funciona com a tela apagada e o app em
 * segundo plano (o serviço de GPS da jornada mantém o processo vivo):
 *
 *   iBeacon   → manufacturer data da Apple (0x004C): 02 15 + UUID [+ major + minor]
 *   Eddystone → service data 0xFEAA: quadro 00 + namespace + instância
 *   MAC       → endereço do aparelho
 *
 * Aceita um beacon (campos no próprio call) ou vários em `beacons: [...]` —
 * sem jornada, o app procura os beacons da frota toda para sugerir a jornada.
 *
 * As permissões (BLUETOOTH_SCAN / localização) são pedidas antes pelo plugin
 * bluetooth-le (initialize). Usado em src/lib/rastreamento/beacon.ts.
 */
@CapacitorPlugin(name = "ScannerBeacon")
public class ScannerBeaconPlugin extends Plugin {

    private static final int APPLE = 0x004C;
    private static final String EDDYSTONE = "0000feaa-0000-1000-8000-00805f9b34fb";

    private BluetoothLeScanner scanner;
    private ScanCallback callback;

    @PluginMethod
    public void iniciar(PluginCall call) {
        pararScan();

        BluetoothManager bm = (BluetoothManager) getContext().getSystemService(Context.BLUETOOTH_SERVICE);
        BluetoothAdapter adaptador = bm != null ? bm.getAdapter() : null;
        if (adaptador == null || !adaptador.isEnabled()) {
            call.reject("Bluetooth desligado.", "BT_DESLIGADO");
            return;
        }
        scanner = adaptador.getBluetoothLeScanner();
        if (scanner == null) {
            call.reject("Bluetooth indisponível.", "BT_INDISPONIVEL");
            return;
        }

        List<ScanFilter> filtros = new ArrayList<>();
        JSArray lista = call.getArray("beacons", null);
        try {
            if (lista != null) {
                for (int i = 0; i < lista.length(); i++) {
                    JSONObject b = lista.optJSONObject(i);
                    if (b == null) continue;
                    try {
                        filtros.add(montarFiltro(new Campos(b)));
                    } catch (IllegalArgumentException ignorado) {
                        // Cadastro inválido de um veículo não impede os outros.
                    }
                }
                if (filtros.isEmpty()) throw new IllegalArgumentException("Nenhum beacon válido.");
            } else {
                filtros.add(montarFiltro(new Campos(call.getData())));
            }
        } catch (IllegalArgumentException e) {
            call.reject(e.getMessage(), "CADASTRO_INVALIDO");
            return;
        }

        ScanSettings ajustes = new ScanSettings.Builder()
            .setScanMode(ScanSettings.SCAN_MODE_LOW_POWER)
            .build();

        callback = new ScanCallback() {
            @Override
            public void onScanResult(int tipo, ScanResult r) {
                JSObject o = new JSObject();
                o.put("ms", System.currentTimeMillis());
                o.put("rssi", r.getRssi());
                o.put("deviceId", r.getDevice() != null ? r.getDevice().getAddress() : null);
                // Bytes do anúncio para a conferência no JS (mesmo formato do bluetooth-le).
                if (r.getScanRecord() != null) {
                    JSObject md = new JSObject();
                    SparseArray<byte[]> dados = r.getScanRecord().getManufacturerSpecificData();
                    if (dados != null) {
                        for (int i = 0; i < dados.size(); i++) md.put(String.valueOf(dados.keyAt(i)), hex(dados.valueAt(i)));
                    }
                    o.put("manufacturerData", md);
                    byte[] ed = r.getScanRecord().getServiceData(ParcelUuid.fromString(EDDYSTONE));
                    JSObject sd = new JSObject();
                    if (ed != null) sd.put(EDDYSTONE, hex(ed));
                    o.put("serviceData", sd);
                }
                notifyListeners("beaconVisto", o);
            }

            @Override
            public void onScanFailed(int codigo) {
                JSObject o = new JSObject();
                o.put("codigo", codigo);
                notifyListeners("falhaScan", o);
            }
        };

        try {
            scanner.startScan(filtros, ajustes, callback);
            call.resolve();
        } catch (SecurityException e) {
            callback = null;
            call.reject("Permissão de Bluetooth negada.", "PERMISSAO");
        }
    }

    @PluginMethod
    public void parar(PluginCall call) {
        pararScan();
        call.resolve();
    }

    @Override
    protected void handleOnDestroy() {
        pararScan();
    }

    private void pararScan() {
        if (scanner != null && callback != null) {
            try {
                scanner.stopScan(callback);
            } catch (Exception ignorado) {
                // Bluetooth desligado no meio: nada a parar.
            }
        }
        callback = null;
    }

    // ─── Com o app FECHADO (sem jornada): o Android acorda o app ao ver o beacon ──

    /** beacons: lista da frota; url/chave: Supabase; token: do aparelho (só envia avistamentos). */
    @PluginMethod
    public void ativarSegundoPlano(PluginCall call) {
        JSArray lista = call.getArray("beacons", null);
        String erro = BeaconSegundoPlano.ativar(getContext(), lista,
            call.getString("url", ""), call.getString("chave", ""), call.getString("token", ""));
        JSObject o = new JSObject();
        o.put("ativo", erro == null);
        o.put("erro", erro);
        o.put("localizacaoSempre", BeaconSegundoPlano.temLocalizacaoSempre(getContext()));
        call.resolve(o);
    }

    @PluginMethod
    public void desativarSegundoPlano(PluginCall call) {
        BeaconSegundoPlano.desativar(getContext(), call.getBoolean("esquecer", false));
        call.resolve();
    }

    /** Avistamentos gravados com o app fechado e ainda não enviados (e limpa a lista). */
    @PluginMethod
    public void lerAvistamentos(PluginCall call) {
        JSObject o = new JSObject();
        o.put("avistamentos", BeaconSegundoPlano.retirarPendentes(getContext()));
        call.resolve(o);
    }

    /** Último veículo sugerido pela notificação ({vehicle_id, placa, ms}) — e limpa. */
    @PluginMethod
    public void lerSugestao(PluginCall call) {
        JSObject o = new JSObject();
        JSONObject s = BeaconSegundoPlano.retirarSugestao(getContext());
        if (s != null) {
            o.put("vehicle_id", s.optString("vehicle_id", null));
            o.put("placa", s.optString("placa", null));
            o.put("ms", s.optLong("ms", 0));
        }
        call.resolve(o);
    }

    /** Android 10+: o scan com o app fechado precisa de "Permitir o tempo todo". */
    @PluginMethod
    public void pedirLocalizacaoSempre(PluginCall call) {
        if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.Q
            && !BeaconSegundoPlano.temLocalizacaoSempre(getContext()) && getActivity() != null) {
            androidx.core.app.ActivityCompat.requestPermissions(getActivity(),
                new String[] { android.Manifest.permission.ACCESS_BACKGROUND_LOCATION }, 4711);
        }
        call.resolve();
    }

    /** Leitura dos campos do cadastro, venha do call ou de um item da lista. */
    static class Campos {
        private final JSONObject o;
        Campos(JSONObject o) { this.o = o; }
        String getString(String k, String padrao) {
            return o.has(k) && !o.isNull(k) ? o.optString(k, padrao) : padrao;
        }
        Integer getInt(String k) {
            return o.has(k) && !o.isNull(k) ? Integer.valueOf(o.optInt(k)) : null;
        }
    }

    static ScanFilter montarFiltro(Campos call) {
        String tipo = call.getString("tipo", "");
        ScanFilter.Builder f = new ScanFilter.Builder();

        if ("ibeacon".equals(tipo)) {
            byte[] uuid = bytes(call.getString("uuid", ""), 16, "UUID do iBeacon inválido.");
            byte[] dados = new byte[22];
            byte[] mascara = new byte[22];
            dados[0] = 0x02; dados[1] = 0x15;
            mascara[0] = (byte) 0xFF; mascara[1] = (byte) 0xFF;
            for (int i = 0; i < 16; i++) { dados[2 + i] = uuid[i]; mascara[2 + i] = (byte) 0xFF; }
            Integer major = call.getInt("major");
            Integer minor = call.getInt("minor");
            if (major != null) {
                dados[18] = (byte) ((major >> 8) & 0xFF); dados[19] = (byte) (major & 0xFF);
                mascara[18] = (byte) 0xFF; mascara[19] = (byte) 0xFF;
            }
            if (minor != null) {
                dados[20] = (byte) ((minor >> 8) & 0xFF); dados[21] = (byte) (minor & 0xFF);
                mascara[20] = (byte) 0xFF; mascara[21] = (byte) 0xFF;
            }
            f.setManufacturerData(APPLE, dados, mascara);
        } else if ("eddystone".equals(tipo)) {
            byte[] ns = bytes(call.getString("namespace_id", ""), 10, "Namespace do Eddystone inválido.");
            byte[] inst = bytes(call.getString("instance_id", ""), 6, "Instância do Eddystone inválida.");
            byte[] dados = new byte[18];
            byte[] mascara = new byte[18];
            dados[0] = 0x00; mascara[0] = (byte) 0xFF;      // quadro UID; byte 1 (potência) livre
            for (int i = 0; i < 10; i++) { dados[2 + i] = ns[i]; mascara[2 + i] = (byte) 0xFF; }
            for (int i = 0; i < 6; i++) { dados[12 + i] = inst[i]; mascara[12 + i] = (byte) 0xFF; }
            f.setServiceData(ParcelUuid.fromString(EDDYSTONE), dados, mascara);
        } else if ("mac".equals(tipo)) {
            String mac = call.getString("mac", "");
            if (mac == null || !BluetoothAdapter.checkBluetoothAddress(mac.toUpperCase())) {
                throw new IllegalArgumentException("MAC do beacon inválido.");
            }
            f.setDeviceAddress(mac.toUpperCase());
        } else {
            throw new IllegalArgumentException("Formato de beacon desconhecido.");
        }
        return f.build();
    }

    private static byte[] bytes(String hex, int tamanho, String erro) {
        String limpo = hex == null ? "" : hex.replaceAll("[^0-9a-fA-F]", "");
        if (limpo.length() != tamanho * 2) throw new IllegalArgumentException(erro);
        byte[] b = new byte[tamanho];
        for (int i = 0; i < tamanho; i++) b[i] = (byte) Integer.parseInt(limpo.substring(i * 2, i * 2 + 2), 16);
        return b;
    }

    private static String hex(byte[] b) {
        StringBuilder s = new StringBuilder(b.length * 2);
        for (byte x : b) s.append(String.format("%02x", x & 0xFF));
        return s.toString();
    }
}
