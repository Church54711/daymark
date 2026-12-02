package app.daymark.budget;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.Proxy;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.security.cert.CertificateException;
import java.security.cert.X509Certificate;
import java.util.Locale;
import java.util.regex.Pattern;
import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLPeerUnverifiedException;
import javax.net.ssl.TrustManager;
import javax.net.ssl.X509TrustManager;

final class HostTransport {
    private static final int MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
    private static final Pattern FINGERPRINT = Pattern.compile("[0-9a-f]{64}");
    private static final Pattern ENTRY_PATH = Pattern.compile("/api/entries/[A-Za-z0-9_-]{1,128}");
    private static final Pattern PRIVATE_ORIGIN = Pattern.compile(
            "https://([0-9.]+)(?::([1-9][0-9]{0,4}))?/?", Pattern.CASE_INSENSITIVE);

    static String checkedOrigin(String input) {
        java.util.regex.Matcher parsed = PRIVATE_ORIGIN.matcher(input == null ? "" : input.trim());
        if (parsed.matches() && isPrivateIPv4(parsed.group(1))) {
            String port = parsed.group(2);
            if (port == null || Integer.parseInt(port) <= 65535) {
                return "https://" + parsed.group(1) + (port == null ? "" : ":" + port);
            }
        }
        throw new IllegalArgumentException("Enter the private HTTPS IPv4 address shown in Daymark on Windows.");
    }

    static boolean isPrivateIPv4(String address) {
        if (address == null || address.length() > 15) return false;
        String[] parts = address.split("\\.", -1);
        if (parts.length != 4) return false;
        int[] octets = new int[4];
        for (int i = 0; i < 4; i++) {
            String part = parts[i];
            if (part.isEmpty() || part.length() > 3 || part.length() > 1 && part.startsWith("0")) return false;
            for (int j = 0; j < part.length(); j++) if (part.charAt(j) < '0' || part.charAt(j) > '9') return false;
            octets[i] = Integer.parseInt(part);
            if (octets[i] > 255) return false;
        }
        return octets[0] == 10 || octets[0] == 192 && octets[1] == 168
                || octets[0] == 172 && octets[1] >= 16 && octets[1] <= 31
                || octets[0] == 100 && octets[1] >= 64 && octets[1] <= 127;
    }

    static String checkedFingerprint(String fingerprint) {
        String normalized = fingerprint.trim().replace(":", "").toLowerCase(Locale.ROOT);
        if (!FINGERPRINT.matcher(normalized).matches()) {
            throw new IllegalArgumentException("Copy the full certificate fingerprint from your Windows app.");
        }
        return normalized;
    }

    static boolean isLedgerRequest(String method, String path) {
        return ("GET".equals(method) && "/api/state".equals(path))
                || ("POST".equals(method) && "/api/import".equals(path))
                || ("PUT".equals(method) && path.matches("/api/restore/[A-Za-z0-9_-]{1,80}"))
                || ("PUT".equals(method) && "/api/plan".equals(path))
                || (("PUT".equals(method) || "DELETE".equals(method)) && ENTRY_PATH.matcher(path).matches());
    }

    static final class Reply {
        final int status;
        final String json;
        Reply(int status, String json) { this.status = status; this.json = json; }
    }

    // The fingerprint from the desktop pairing screen authenticates the device even when
    // its LAN address changes. Check during the TLS handshake, before sending the code or token.
    static Reply send(String origin, String fingerprint, String token, String method,
                      String path, String body) throws IOException, GeneralSecurityException {
        return send(origin, fingerprint, token, method, path, body, 3000, 10000);
    }

    static Reply send(String origin, String fingerprint, String token, String method,
                      String path, String body, int connectTimeout, int readTimeout)
            throws IOException, GeneralSecurityException {
        HttpsURLConnection connection = (HttpsURLConnection) URI.create(checkedOrigin(origin) + path)
                .toURL().openConnection(Proxy.NO_PROXY);
        return exchange(connection, fingerprint, token, method, body, connectTimeout, readTimeout);
    }

    // Tests can inject a loopback fixture connection here, below the production
    // origin policy. No production caller can pair with a loopback address.
    static Reply exchange(HttpsURLConnection connection, String fingerprint, String token,
                          String method, String body, int connectTimeout, int readTimeout)
            throws IOException, GeneralSecurityException {
        byte[] pin = decodeFingerprint(checkedFingerprint(fingerprint));
        X509TrustManager trust = new X509TrustManager() {
            public X509Certificate[] getAcceptedIssuers() { return new X509Certificate[0]; }
            public void checkClientTrusted(X509Certificate[] chain, String type) throws CertificateException {
                throw new CertificateException("Client certificates are unsupported");
            }
            public void checkServerTrusted(X509Certificate[] chain, String type) throws CertificateException {
                if (chain == null || chain.length == 0 || !matches(chain[0], pin)) {
                    throw new CertificateException("Daymark host fingerprint mismatch");
                }
                chain[0].checkValidity();
            }
        };
        SSLContext tls = SSLContext.getInstance("TLS");
        tls.init(null, new TrustManager[]{trust}, null);
        try {
            connection.setSSLSocketFactory(tls.getSocketFactory());
            connection.setHostnameVerifier((host, session) -> {
                try {
                    return matches((X509Certificate) session.getPeerCertificates()[0], pin);
                } catch (SSLPeerUnverifiedException | CertificateException ignored) { return false; }
            });
            connection.setInstanceFollowRedirects(false);
            connection.setUseCaches(false);
            connection.setConnectTimeout(connectTimeout);
            connection.setReadTimeout(readTimeout);
            connection.setRequestMethod(method);
            connection.setRequestProperty("Accept", "application/json");
            if (token != null) connection.setRequestProperty("Authorization", "Bearer " + token);
            if (!"GET".equals(method)) {
                byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
                connection.setDoOutput(true);
                connection.setFixedLengthStreamingMode(bytes.length);
                connection.setRequestProperty("Content-Type", "application/json");
                try (OutputStream stream = connection.getOutputStream()) { stream.write(bytes); }
            }
            int code = connection.getResponseCode();
            if (code >= 300 && code < 400) {
                return new Reply(502, "{\"error\":\"Daymark refused a redirect from the paired host.\"}");
            }
            try (InputStream stream = code >= 400 ? connection.getErrorStream() : connection.getInputStream()) {
                return new Reply(code, readJson(stream));
            }
        } finally {
            connection.disconnect();
        }
    }

    private static String readJson(InputStream stream) throws IOException {
        if (stream == null) return "{}";
        ByteArrayOutputStream result = new ByteArrayOutputStream();
        byte[] buffer = new byte[16 * 1024];
        int count;
        while ((count = stream.read(buffer)) != -1) {
            if (result.size() + count > MAX_RESPONSE_BYTES) throw new IOException("Ledger response exceeds size limit");
            result.write(buffer, 0, count);
        }
        return result.size() == 0 ? "{}" : result.toString("UTF-8");
    }

    private static boolean matches(X509Certificate cert, byte[] pin) throws CertificateException {
        try {
            byte[] digest = MessageDigest.getInstance("SHA-256").digest(cert.getEncoded());
            return MessageDigest.isEqual(digest, pin);
        } catch (GeneralSecurityException e) {
            throw new CertificateException(e);
        }
    }

    private static byte[] decodeFingerprint(String hex) {
        byte[] bytes = new byte[32];
        for (int i = 0; i < bytes.length; i++) {
            bytes[i] = (byte) Integer.parseInt(hex.substring(i * 2, i * 2 + 2), 16);
        }
        return bytes;
    }
}
