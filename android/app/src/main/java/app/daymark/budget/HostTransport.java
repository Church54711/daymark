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

    static String checkedOrigin(String input) {
        try {
            URI uri = URI.create(input.trim());
            if ("https".equalsIgnoreCase(uri.getScheme()) && uri.getHost() != null
                    && uri.getRawUserInfo() == null && uri.getRawQuery() == null
                    && uri.getRawFragment() == null && uri.getPort() >= -1
                    && uri.getPort() != 0 && uri.getPort() <= 65535
                    && (uri.getRawPath().isEmpty() || "/".equals(uri.getRawPath()))) {
                return "https://" + uri.getRawAuthority();
            }
        } catch (IllegalArgumentException ignored) { }
        throw new IllegalArgumentException("Enter the HTTPS address shown in Daymark on Windows.");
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
        HttpsURLConnection connection = (HttpsURLConnection) URI.create(checkedOrigin(origin) + path)
                .toURL().openConnection(Proxy.NO_PROXY);
        try {
            connection.setSSLSocketFactory(tls.getSocketFactory());
            connection.setHostnameVerifier((host, session) -> {
                try {
                    return matches((X509Certificate) session.getPeerCertificates()[0], pin);
                } catch (SSLPeerUnverifiedException | CertificateException ignored) { return false; }
            });
            connection.setInstanceFollowRedirects(false);
            connection.setUseCaches(false);
            connection.setConnectTimeout(6000);
            connection.setReadTimeout(10000);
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
