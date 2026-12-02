package app.daymark.budget;

import android.os.Build;
import java.io.IOException;
import java.net.InetAddress;
import java.security.GeneralSecurityException;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** Runs on the serialized bridge worker. Credential changes commit only after the PC is verified. */
final class PairedComputer {
    private final PairingStore vault;
    private final ExecutorService dns = Executors.newSingleThreadExecutor();

    PairedComputer(PairingStore vault) { this.vault = vault; }
    void close() { dns.shutdownNow(); }

    static JSONObject status(JSONObject credentials) throws JSONException {
        JSONObject status = new JSONObject().put("paired", credentials != null);
        if (credentials != null) status.put("url", credentials.getString("url"))
                .put("fingerprint", credentials.getString("fingerprint"))
                .put("hostId", credentials.optString("hostId", ""))
                .put("hostLabel", credentials.optString("hostLabel", ""));
        return status;
    }

    HostTransport.Reply connect(JSONObject details, boolean reconnect)
            throws IOException, GeneralSecurityException, JSONException {
        String origin = HostTransport.checkedOrigin(details.optString("url", ""));
        String pin = HostTransport.checkedFingerprint(details.optString("fingerprint", ""));
        String code = details.optString("code", "").trim();
        JSONObject saved = vault.get();
        if (reconnect && saved == null) return error(401, "Pair this phone with Windows first.");
        if (saved != null && !pin.equals(saved.getString("fingerprint"))) {
            return error(409, "The saved fingerprint differs. Windows may have restored the ledger, or this may be a different PC. Open Connections to review this phone's saved ledger before pairing.");
        }
        if (saved != null) {
            HostTransport.Reply verified = deviceInfo(origin, pin, saved.getString("token"));
            if (verified.status / 100 == 2) {
                HostTransport.Reply result = remember(saved, origin, new JSONObject(verified.json));
                return result != null ? result : connected(saved);
            }
            if (verified.status != 401 || code.isEmpty()) return verified;
        }
        if (!code.matches("[A-Za-z0-9-]{4,32}")) {
            return error(400, "Enter the new pairing code shown in the Windows app.");
        }
        JSONObject redeem = new JSONObject().put("code", code).put("name", Build.MODEL);
        HostTransport.Reply reply = HostTransport.send(origin, pin, null, "POST", "/api/pair/redeem", redeem.toString());
        if (reply.status / 100 != 2) return reply;
        JSONObject info = new JSONObject(reply.json);
        String token = info.optString("token", "");
        if (token.isEmpty()) return error(502, "The computer returned an incomplete pairing.");
        if (info.optString("hostId", "").isEmpty()) {
            HostTransport.Reply legacy = deviceInfo(origin, pin, token);
            if (legacy.status / 100 != 2) return legacy;
            info = new JSONObject(legacy.json);
        }
        JSONObject updated = saved == null ? new JSONObject() : new JSONObject(saved.toString());
        updated.put("fingerprint", pin).put("token", token);
        HostTransport.Reply mismatch = applyHostInfo(updated, origin, info);
        if (mismatch != null) return mismatch;
        vault.save(updated);
        return connected(updated);
    }

    private static HostTransport.Reply deviceInfo(String origin, String pin, String token)
            throws IOException, GeneralSecurityException {
        HostTransport.Reply info = HostTransport.send(origin, pin, token, "GET", "/api/device-info", "", 1500, 2500);
        if (info.status == 403 || info.status == 404 || info.status == 405) {
            // Older hosts authenticate the same token at /state and return 403 for unknown device routes.
            return HostTransport.send(origin, pin, token, "GET", "/api/state", "");
        }
        return info;
    }

    HostTransport.Reply request(JSONObject saved, String method, String path, String body)
            throws IOException, GeneralSecurityException, JSONException {
        String origin = saved.getString("url");
        String pin = saved.getString("fingerprint");
        String token = saved.getString("token");
        if (!"GET".equals(method) || !"/api/state".equals(path)) {
            // Every sync starts with a state pull. Never replay a possibly committed
            // write after an ambiguous transport failure.
            return HostTransport.send(origin, pin, token, method, path, body);
        }
        HostTransport.Reply reply;
        try {
            reply = HostTransport.send(origin, pin, token, method, path, body);
        } catch (IOException first) {
            for (String other : RecoveryAddresses.candidates(origin, saved.optString("hostLabel"),
                    addresses(saved.optJSONArray("addresses")), this::resolve)) {
                try {
                    HostTransport.Reply verified = deviceInfo(other, pin, token);
                    if (verified.status == 401) return verified;
                    if (verified.status / 100 != 2) continue;
                    HostTransport.Reply mismatch = remember(saved, other, new JSONObject(verified.json));
                    if (mismatch != null) return mismatch;
                } catch (IOException ignored) { continue; }
                return readState(saved, other, HostTransport.send(other, pin, token, method, path, body));
            }
            throw first;
        }
        return readState(saved, origin, reply);
    }

    private HostTransport.Reply readState(JSONObject saved, String origin, HostTransport.Reply reply)
            throws IOException, GeneralSecurityException, JSONException {
        if (reply.status / 100 != 2) return reply;
        HostTransport.Reply mismatch = remember(saved, origin, new JSONObject(reply.json));
        return mismatch == null ? reply : mismatch;
    }

    private HostTransport.Reply remember(JSONObject saved, String origin, JSONObject info)
            throws JSONException, GeneralSecurityException, IOException {
        String prior = saved.toString();
        HostTransport.Reply error = applyHostInfo(saved, origin, info);
        if (error == null && !prior.equals(saved.toString())) vault.save(saved);
        return error;
    }

    private static HostTransport.Reply applyHostInfo(JSONObject saved, String origin, JSONObject info)
            throws JSONException {
        String identity = info.optString("hostId", "");
        if (identity.isEmpty()) return error(502, "The computer did not identify its ledger.");
        if (saved.has("hostId") && !identity.equals(saved.getString("hostId"))) {
            return error(409, "This computer is serving a different ledger. Your saved connection was kept.");
        }
        saved.put("url", origin).put("hostId", identity);
        JSONObject discovery = info.optJSONObject("discovery");
        if (discovery != null) {
            saved.put("hostLabel", RecoveryAddresses.localLabel(discovery.optString("hostLabel")));
            saved.put("addresses", new JSONArray(addresses(discovery.optJSONArray("addresses"))));
        }
        return null;
    }

    private static List<String> addresses(JSONArray items) {
        List<String> result = new ArrayList<>();
        if (items != null) for (int i = 0; i < items.length() && result.size() < RecoveryAddresses.MAX_ALTERNATES; i++) {
            String ip = items.optString(i);
            if (HostTransport.isPrivateIPv4(ip) && !result.contains(ip)) result.add(ip);
        }
        return result;
    }

    private InetAddress[] resolve(String label) throws IOException {
        Future<InetAddress[]> result = dns.submit(() -> InetAddress.getAllByName(label));
        try {
            return result.get(2, TimeUnit.SECONDS);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new IOException(e);
        } catch (TimeoutException | ExecutionException e) {
            throw new IOException(e);
        } finally { result.cancel(true); }
    }

    private static HostTransport.Reply connected(JSONObject saved) throws JSONException {
        return new HostTransport.Reply(200, status(saved).toString());
    }

    private static HostTransport.Reply error(int status, String message) {
        return new HostTransport.Reply(status, "{\"error\":" + JSONObject.quote(message) + "}");
    }
}
