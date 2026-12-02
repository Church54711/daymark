package app.daymark.budget;

import static org.junit.Assert.*;
import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.InetAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.util.HexFormat;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import javax.net.ssl.KeyManagerFactory;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLServerSocket;
import javax.net.ssl.SSLSocket;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

public class HostTransportTest {
    @Rule public final TemporaryFolder temp = new TemporaryFolder();

    @Test public void pairingAddressesAcceptOnlyHttpsOrigins() {
        assertEquals("https://10.0.2.2:47832", HostTransport.checkedOrigin(" https://10.0.2.2:47832/ "));
        for (String invalid : new String[]{"http://localhost:47832", "https://user@host",
                "https://host/path", "https://host?q=x", "https://host#fragment", "https://host:70000"}) {
            assertThrows(IllegalArgumentException.class, () -> HostTransport.checkedOrigin(invalid));
        }
        assertThrows(IllegalArgumentException.class, () -> HostTransport.checkedFingerprint("aa:bb"));
    }

    @Test public void mobilePermissionsAllowOnlyLedgerOperations() {
        assertTrue(HostTransport.isLedgerRequest("PUT", "/api/entries/txn_10-22"));
        assertTrue(HostTransport.isLedgerRequest("POST", "/api/import"));
        assertFalse(HostTransport.isLedgerRequest("PUT", "/api/import"));
        assertFalse(HostTransport.isLedgerRequest("POST", "/api/import/../agent"));
        assertTrue(HostTransport.isLedgerRequest("GET", "/api/state"));
        assertTrue(HostTransport.isLedgerRequest("DELETE", "/api/entries/x"));
        assertFalse(HostTransport.isLedgerRequest("GET", "/api/agent"));
        assertFalse(HostTransport.isLedgerRequest("PUT", "/api/entries/../agent"));
        assertFalse(HostTransport.isLedgerRequest("DELETE", "/api/plan"));
    }

    @Test public void pinnedHandshakePrecedesSecretsAndRefusesRedirects() throws Exception {
        Path p12 = temp.getRoot().toPath().resolve("host.p12");
        String keytool = System.getProperty("os.name").startsWith("Windows") ? "keytool.exe" : "keytool";
        var generate = new ProcessBuilder(Path.of(System.getProperty("java.home"), "bin", keytool).toString(),
                "-genkeypair", "-keyalg", "EC", "-groupname", "secp256r1", "-keystore", p12.toString(),
                "-storepass", "fixture-only", "-alias", "host", "-dname", "CN=Daymark fixture",
                "-validity", "1").redirectErrorStream(true).start();
        String output = new String(generate.getInputStream().readAllBytes(), StandardCharsets.UTF_8);
        assertEquals(output, 0, generate.waitFor());
        KeyStore ks = KeyStore.getInstance("PKCS12");
        try (InputStream file = Files.newInputStream(p12)) { ks.load(file, "fixture-only".toCharArray()); }
        String fingerprint = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                .digest(ks.getCertificate("host").getEncoded()));
        KeyManagerFactory keys = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm());
        keys.init(ks, "fixture-only".toCharArray());
        SSLContext tls = SSLContext.getInstance("TLS");
        tls.init(keys.getKeyManagers(), null, null);
        AtomicInteger hits = new AtomicInteger();
        AtomicReference<String> authorization = new AtomicReference<>();
        try (SSLServerSocket server = (SSLServerSocket) tls.getServerSocketFactory()
                .createServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))) {
            Thread service = new Thread(() -> {
                while (!server.isClosed()) {
                    try (SSLSocket remote = (SSLSocket) server.accept()) {
                        BufferedReader input = new BufferedReader(new InputStreamReader(remote.getInputStream(), StandardCharsets.US_ASCII));
                        String request = input.readLine();
                        if (request == null) continue;
                        String header;
                        while ((header = input.readLine()) != null && !header.isEmpty()) {
                            if (header.regionMatches(true, 0, "Authorization: ", 0, 15)) authorization.set(header.substring(15));
                        }
                        String response;
                        if (request.startsWith("GET /redirect ")) {
                            response = "HTTP/1.1 302 Found\r\nLocation: /api/state\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                        } else {
                            hits.incrementAndGet();
                            response = "HTTP/1.1 200 OK\r\nContent-Length: 14\r\nConnection: close\r\n\r\n{\"entries\":[]}";
                        }
                        remote.getOutputStream().write(response.getBytes(StandardCharsets.US_ASCII));
                    } catch (IOException ignored) { /* A rejected handshake produces no request. */ }
                }
            });
            service.setDaemon(true);
            service.start();
            String origin = "https://127.0.0.1:" + server.getLocalPort();
            assertThrows(IOException.class, () -> HostTransport.send(origin, "a".repeat(64),
                    "synthetic-token", "GET", "/api/state", ""));
            assertEquals(0, hits.get());
            var ok = HostTransport.send(origin, fingerprint, "synthetic-token", "GET", "/api/state", "");
            assertEquals(200, ok.status);
            assertEquals("{\"entries\":[]}", ok.json);
            assertEquals("Bearer synthetic-token", authorization.get());
            assertEquals(502, HostTransport.send(origin, fingerprint, "synthetic-token", "GET", "/redirect", "").status);
            assertEquals(1, hits.get());
        }
    }
}
