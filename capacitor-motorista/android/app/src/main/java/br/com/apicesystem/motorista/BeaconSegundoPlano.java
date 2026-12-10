package br.com.apicesystem.motorista;

import android.Manifest;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothManager;
import android.bluetooth.le.BluetoothLeScanner;
import android.bluetooth.le.ScanFilter;
import android.bluetooth.le.ScanRecord;
import android.bluetooth.le.ScanResult;
import android.bluetooth.le.ScanSettings;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.location.Location;
import android.location.LocationManager;
import android.os.Build;
import android.os.CancellationSignal;
import android.os.ParcelUuid;
import android.os.SystemClock;

import androidx.core.app.NotificationCompat;
import androidx.core.content.ContextCompat;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.TimeZone;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

/**
 * Beacon da frota com o app FECHADO (sem jornada aberta).
 *
 * O scan é entregue pelo próprio Android a um BroadcastReceiver (startScan com
 * PendingIntent, Android 8+): o chip de Bluetooth filtra os beacons cadastrados
 * e acorda o app só quando vê um deles, mesmo fechado e com a tela apagada.
 *
 * Ao ver o beacon de um veículo (no máximo 1 vez por minuto por veículo):
 *   1. pega uma posição (velocidade do GPS);
 *   2. guarda o avistamento e tenta enviar na hora para
 *      `frota_app_avistamentos_por_token` (token do aparelho — sem login);
 *      sem rede, fica guardado e sobe no próximo avistamento ou quando o app abrir;
 *   3. mostra a notificação "Iniciar jornada neste veículo?" (1 a cada 30 min
 *      por veículo; outra se o veículo estiver andando).
 *
 * O servidor avisa o gestor se o veículo estava andando sem nenhuma jornada.
 * Com a jornada aberta o app desliga isto (o scan da jornada assume).
 */
public final class BeaconSegundoPlano {

    private BeaconSegundoPlano() {}

    static final String PREFS = "rastreamento_beacon_bg";
    private static final int APPLE = 0x004C;
    private static final ParcelUuid EDDYSTONE = ParcelUuid.fromString("0000feaa-0000-1000-8000-00805f9b34fb");
    private static final String CANAL = "beacon_veiculo";
    private static final long REGISTRAR_CADA_MS = 60_000L;
    private static final long NOTIFICAR_CADA_MS = 30 * 60_000L;
    private static final int MAX_PENDENTES = 500;
    private static final double KMH_ANDANDO = 15;

    private static SharedPreferences prefs(Context c) {
        return c.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    static boolean temLocalizacaoSempre(Context c) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            return ContextCompat.checkSelfPermission(c, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED;
        }
        return ContextCompat.checkSelfPermission(c, Manifest.permission.ACCESS_BACKGROUND_LOCATION) == PackageManager.PERMISSION_GRANTED;
    }

    private static PendingIntent intencao(Context c) {
        Intent i = new Intent(c, BeaconReceiver.class).setAction(BeaconReceiver.ACAO);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        // O Android preenche os resultados do scan na intenção: precisa ser mutável.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) flags |= PendingIntent.FLAG_MUTABLE;
        return PendingIntent.getBroadcast(c, 0, i, flags);
    }

    private static BluetoothLeScanner scanner(Context c) {
        BluetoothManager bm = (BluetoothManager) c.getSystemService(Context.BLUETOOTH_SERVICE);
        BluetoothAdapter a = bm != null ? bm.getAdapter() : null;
        if (a == null || !a.isEnabled()) return null;
        return a.getBluetoothLeScanner();
    }

    /** Guarda a configuração e liga o scan. Devolve null se ligou, ou o motivo. */
    static String ativar(Context c, JSONArray beacons, String url, String chave, String token) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return "Android 8 ou mais novo é necessário.";
        if (beacons == null || beacons.length() == 0) return "Nenhum beacon cadastrado na frota.";
        prefs(c).edit()
            .putBoolean("ativo", true)
            .putString("beacons", beacons.toString())
            .putString("url", url == null ? "" : url)
            .putString("chave", chave == null ? "" : chave)
            .putString("token", token == null ? "" : token)
            .apply();
        return ligarScan(c);
    }

    /** Liga de novo com a configuração guardada (depois de reiniciar o celular). */
    static String religar(Context c) {
        if (!prefs(c).getBoolean("ativo", false)) return "desativado";
        return ligarScan(c);
    }

    private static String ligarScan(Context c) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return "Android antigo.";
        BluetoothLeScanner sc = scanner(c);
        if (sc == null) return "Bluetooth desligado.";
        List<ScanFilter> filtros = new ArrayList<>();
        JSONArray lista = beacons(c);
        for (int i = 0; i < lista.length(); i++) {
            JSONObject b = lista.optJSONObject(i);
            if (b == null) continue;
            try {
                filtros.add(ScannerBeaconPlugin.montarFiltro(new ScannerBeaconPlugin.Campos(b)));
            } catch (IllegalArgumentException ignorado) {
                // Cadastro inválido de um veículo não impede os outros.
            }
        }
        if (filtros.isEmpty()) return "Nenhum beacon válido.";
        ScanSettings ajustes = new ScanSettings.Builder()
            .setScanMode(ScanSettings.SCAN_MODE_LOW_POWER)
            .build();
        try {
            sc.stopScan(intencao(c));
        } catch (Exception ignorado) {
            // Não havia scan ligado.
        }
        try {
            int r = sc.startScan(filtros, ajustes, intencao(c));
            return r == 0 ? null : "O Android recusou o scan (código " + r + ").";
        } catch (SecurityException e) {
            return "Permissão de Bluetooth negada.";
        }
    }

    static void desativar(Context c, boolean esquecer) {
        SharedPreferences.Editor e = prefs(c).edit().putBoolean("ativo", false);
        if (esquecer) e.remove("token").remove("beacons").remove("pendentes").remove("sugestao");
        e.apply();
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        BluetoothLeScanner sc = scanner(c);
        if (sc == null) return;
        try {
            sc.stopScan(intencao(c));
        } catch (Exception ignorado) {
            // Bluetooth desligado: nada a parar.
        }
    }

    static boolean ativo(Context c) {
        return prefs(c).getBoolean("ativo", false);
    }

    private static JSONArray beacons(Context c) {
        try {
            return new JSONArray(prefs(c).getString("beacons", "[]"));
        } catch (Exception e) {
            return new JSONArray();
        }
    }

    // ─── Resultado do scan (BeaconReceiver, fora da thread principal) ─────────

    static void processar(Context c, List<ScanResult> resultados) {
        JSONArray lista = beacons(c);
        Map<String, JSONObject> vistos = new HashMap<>();
        Map<String, Integer> rssi = new HashMap<>();
        for (ScanResult r : resultados) {
            JSONObject b = identificar(r, lista);
            if (b == null) continue;
            String v = b.optString("vehicle_id", "");
            if (v.isEmpty()) continue;
            vistos.put(v, b);
            Integer antes = rssi.get(v);
            if (antes == null || r.getRssi() > antes) rssi.put(v, r.getRssi());
        }
        if (vistos.isEmpty()) return;

        SharedPreferences p = prefs(c);
        long agora = System.currentTimeMillis();
        List<String> registrar = new ArrayList<>();
        for (String v : vistos.keySet()) {
            if (agora - p.getLong("visto:" + v, 0) >= REGISTRAR_CADA_MS) registrar.add(v);
        }
        if (registrar.isEmpty()) return;
        SharedPreferences.Editor ed = p.edit();
        for (String v : registrar) ed.putLong("visto:" + v, agora);
        ed.apply();

        Location pos = posicao(c);
        Double kmh = pos != null && pos.hasSpeed() ? Math.round(pos.getSpeed() * 36.0) / 10.0 : null;

        for (String v : registrar) {
            JSONObject b = vistos.get(v);
            String placa = b.optString("placa", "");
            try {
                JSONObject a = new JSONObject();
                a.put("uid", UUID.randomUUID().toString());
                a.put("vehicle_id", v);
                a.put("t", iso(agora));
                a.put("ms", agora);
                a.put("lat", pos != null ? pos.getLatitude() : JSONObject.NULL);
                a.put("lon", pos != null ? pos.getLongitude() : JSONObject.NULL);
                a.put("kmh", kmh != null ? kmh : JSONObject.NULL);
                a.put("rssi", rssi.get(v));
                a.put("origem", "app_fechado");
                guardar(c, a);
            } catch (Exception ignorado) {
                // JSON não falha com esses valores.
            }
            boolean andando = kmh != null && kmh >= KMH_ANDANDO;
            sugerir(c, v, placa, andando, agora);
        }
        enviarPendentes(c);
    }

    /** Qual beacon da lista é este anúncio (o filtro do Android já deixou passar só os da frota). */
    static JSONObject identificar(ScanResult r, JSONArray lista) {
        ScanRecord rec = r.getScanRecord();
        String mac = r.getDevice() != null ? r.getDevice().getAddress() : null;
        byte[] apple = rec != null ? rec.getManufacturerSpecificData(APPLE) : null;
        byte[] edd = rec != null ? rec.getServiceData(EDDYSTONE) : null;
        for (int i = 0; i < lista.length(); i++) {
            JSONObject b = lista.optJSONObject(i);
            if (b == null) continue;
            String tipo = b.optString("tipo", "");
            String bMac = b.isNull("mac") ? "" : b.optString("mac", "");
            if ("ibeacon".equals(tipo)) {
                if (apple == null || apple.length < 22 || apple[0] != 0x02 || apple[1] != 0x15) continue;
                if (!hex(apple, 2, 16).equals(limpo(b.optString("uuid", "")))) continue;
                if (!b.isNull("major") && b.has("major") && u16(apple, 18) != b.optInt("major")) continue;
                if (!b.isNull("minor") && b.has("minor") && u16(apple, 20) != b.optInt("minor")) continue;
                if (!bMac.isEmpty() && mac != null && !bMac.equalsIgnoreCase(mac)) continue;
                return b;
            } else if ("eddystone".equals(tipo)) {
                if (edd == null || edd.length < 18 || edd[0] != 0x00) continue;
                if (!hex(edd, 2, 10).equals(limpo(b.optString("namespace_id", "")))) continue;
                if (!hex(edd, 12, 6).equals(limpo(b.optString("instance_id", "")))) continue;
                return b;
            } else if ("mac".equals(tipo)) {
                if (mac != null && bMac.equalsIgnoreCase(mac)) return b;
            }
        }
        return null;
    }

    private static int u16(byte[] b, int i) {
        return ((b[i] & 0xFF) << 8) | (b[i + 1] & 0xFF);
    }

    private static String limpo(String s) {
        return s == null ? "" : s.replaceAll("[^0-9a-fA-F]", "").toLowerCase(Locale.ROOT);
    }

    private static String hex(byte[] b, int de, int n) {
        StringBuilder s = new StringBuilder(n * 2);
        for (int i = de; i < de + n; i++) s.append(String.format(Locale.ROOT, "%02x", b[i] & 0xFF));
        return s.toString();
    }

    private static String iso(long ms) {
        SimpleDateFormat f = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.ROOT);
        f.setTimeZone(TimeZone.getTimeZone("UTC"));
        return f.format(new Date(ms));
    }

    // ─── Posição (uma leitura, com velocidade) ────────────────────────────────

    private static Location posicao(Context c) {
        if (ContextCompat.checkSelfPermission(c, Manifest.permission.ACCESS_FINE_LOCATION) != PackageManager.PERMISSION_GRANTED) {
            return null;
        }
        LocationManager lm = (LocationManager) c.getSystemService(Context.LOCATION_SERVICE);
        if (lm == null) return null;
        try {
            Location ultima = lm.getLastKnownLocation(LocationManager.GPS_PROVIDER);
            long idadeMs = ultima != null
                ? (SystemClock.elapsedRealtimeNanos() - ultima.getElapsedRealtimeNanos()) / 1_000_000L
                : Long.MAX_VALUE;
            if (ultima != null && idadeMs < 30_000L && ultima.hasSpeed()) return ultima;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R && lm.isProviderEnabled(LocationManager.GPS_PROVIDER)) {
                final Location[] achada = { null };
                CountDownLatch pronto = new CountDownLatch(1);
                CancellationSignal cancelar = new CancellationSignal();
                lm.getCurrentLocation(LocationManager.GPS_PROVIDER, cancelar, c.getMainExecutor(), (Location l) -> {
                    achada[0] = l;
                    pronto.countDown();
                });
                if (!pronto.await(20, TimeUnit.SECONDS)) cancelar.cancel();
                if (achada[0] != null) return achada[0];
            }
            return ultima != null && idadeMs < 120_000L ? ultima : null;
        } catch (SecurityException | InterruptedException e) {
            return null;
        }
    }

    // ─── Fila local e envio ───────────────────────────────────────────────────

    private static synchronized JSONArray pendentes(Context c) {
        try {
            return new JSONArray(prefs(c).getString("pendentes", "[]"));
        } catch (Exception e) {
            return new JSONArray();
        }
    }

    private static synchronized void guardar(Context c, JSONObject a) {
        JSONArray lista = pendentes(c);
        lista.put(a);
        JSONArray cortada = new JSONArray();
        for (int i = Math.max(0, lista.length() - MAX_PENDENTES); i < lista.length(); i++) cortada.put(lista.opt(i));
        prefs(c).edit().putString("pendentes", cortada.toString()).apply();
    }

    private static synchronized void remover(Context c, Set<String> uids) {
        JSONArray lista = pendentes(c);
        JSONArray resto = new JSONArray();
        for (int i = 0; i < lista.length(); i++) {
            JSONObject a = lista.optJSONObject(i);
            if (a != null && !uids.contains(a.optString("uid"))) resto.put(a);
        }
        prefs(c).edit().putString("pendentes", resto.toString()).apply();
    }

    /** O app abriu: entrega o que não subiu para a fila do JavaScript (que envia logado). */
    static synchronized JSONArray retirarPendentes(Context c) {
        JSONArray lista = pendentes(c);
        prefs(c).edit().putString("pendentes", "[]").apply();
        return lista;
    }

    static void enviarPendentes(Context c) {
        SharedPreferences p = prefs(c);
        String url = p.getString("url", ""), chave = p.getString("chave", ""), token = p.getString("token", "");
        if (url.isEmpty() || chave.isEmpty() || token.isEmpty()) return;
        JSONArray lista = pendentes(c);
        if (lista.length() == 0) return;
        HttpURLConnection con = null;
        try {
            JSONArray lote = new JSONArray();
            for (int i = 0; i < Math.min(lista.length(), 200); i++) {
                JSONObject a = new JSONObject(lista.getJSONObject(i).toString());
                a.remove("ms");
                a.remove("origem");
                lote.put(a);
            }
            JSONObject corpo = new JSONObject();
            corpo.put("p_token", token);
            corpo.put("p_avistamentos", lote);

            con = (HttpURLConnection) new URL(url.replaceAll("/+$", "") + "/rest/v1/rpc/frota_app_avistamentos_por_token").openConnection();
            con.setRequestMethod("POST");
            con.setConnectTimeout(10_000);
            con.setReadTimeout(10_000);
            con.setDoOutput(true);
            con.setRequestProperty("Content-Type", "application/json");
            con.setRequestProperty("apikey", chave);
            con.setRequestProperty("Authorization", "Bearer " + chave);
            try (OutputStream o = con.getOutputStream()) {
                o.write(corpo.toString().getBytes(StandardCharsets.UTF_8));
            }
            int st = con.getResponseCode();
            if (st < 200 || st >= 300) return;   // sem rede, token revogado...: o app envia logado ao abrir
            String txt;
            try (InputStream in = con.getInputStream()) {
                txt = new String(lerTudo(in), StandardCharsets.UTF_8);
            }
            JSONObject r = new JSONObject(txt);
            Set<String> feitos = new HashSet<>();
            JSONArray ac = r.optJSONArray("aceitos");
            if (ac != null) for (int i = 0; i < ac.length(); i++) feitos.add(ac.optString(i));
            JSONArray ds = r.optJSONArray("descartados");
            if (ds != null) for (int i = 0; i < ds.length(); i++) {
                JSONObject d = ds.optJSONObject(i);
                if (d != null) feitos.add(d.optString("uid"));
            }
            remover(c, feitos);
        } catch (Exception ignorado) {
            // Sem rede: tenta no próximo avistamento ou o app envia ao abrir.
        } finally {
            if (con != null) con.disconnect();
        }
    }

    private static byte[] lerTudo(InputStream in) throws java.io.IOException {
        java.io.ByteArrayOutputStream b = new java.io.ByteArrayOutputStream();
        byte[] buf = new byte[4096];
        int n;
        while ((n = in.read(buf)) > 0) b.write(buf, 0, n);
        return b.toByteArray();
    }

    // ─── Sugestão "Iniciar jornada neste veículo?" ────────────────────────────

    private static void sugerir(Context c, String vehicleId, String placa, boolean andando, long agora) {
        SharedPreferences p = prefs(c);
        try {
            JSONObject s = new JSONObject();
            s.put("vehicle_id", vehicleId);
            s.put("placa", placa);
            s.put("ms", agora);
            p.edit().putString("sugestao", s.toString()).apply();
        } catch (Exception ignorado) {
            // JSON não falha.
        }

        String chave = (andando ? "notif_andando:" : "notif:") + vehicleId;
        if (agora - p.getLong(chave, 0) < NOTIFICAR_CADA_MS) return;
        if (Build.VERSION.SDK_INT >= 33
            && ContextCompat.checkSelfPermission(c, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            return;
        }
        p.edit().putLong(chave, agora).apply();

        NotificationManager nm = (NotificationManager) c.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel canal = new NotificationChannel(CANAL, "Veículo por perto", NotificationManager.IMPORTANCE_HIGH);
            canal.setDescription("Avisa quando o celular está no veículo sem jornada aberta.");
            nm.createNotificationChannel(canal);
        }
        Intent abrir = c.getPackageManager().getLaunchIntentForPackage(c.getPackageName());
        if (abrir == null) return;
        abrir.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        abrir.putExtra("sugestao_vehicle_id", vehicleId);
        PendingIntent toque = PendingIntent.getActivity(c, vehicleId.hashCode(), abrir,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        String nome = placa == null || placa.isEmpty() ? "da frota" : placa;
        NotificationCompat.Builder n = new NotificationCompat.Builder(c, CANAL)
            .setSmallIcon(android.R.drawable.stat_sys_data_bluetooth)
            .setContentTitle(andando ? "Veículo " + nome + " andando sem jornada" : "Iniciar jornada no veículo " + nome + "?")
            .setContentText(andando
                ? "O gestor foi avisado. Toque para iniciar a jornada."
                : "O celular está perto do beacon deste veículo. Toque para iniciar.")
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setAutoCancel(true)
            .setContentIntent(toque);
        nm.notify(("beacon:" + vehicleId).hashCode(), n.build());
    }

    static synchronized JSONObject retirarSugestao(Context c) {
        String s = prefs(c).getString("sugestao", null);
        prefs(c).edit().remove("sugestao").apply();
        if (s == null) return null;
        try {
            return new JSONObject(s);
        } catch (Exception e) {
            return null;
        }
    }
}
