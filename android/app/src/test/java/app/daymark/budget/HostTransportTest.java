package app.daymark.budget;

import static org.junit.Assert.*;
import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.InetAddress;
import java.net.Proxy;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.util.HexFormat;
import java.util.List;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import javax.net.ssl.KeyManagerFactory;
import javax.net.ssl.HttpsURLConnection;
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
        for (String ip : List.of("192.168.1.1", "172.16.0.1", "172.31.255.254", "100.64.0.1", "100.127.255.254")) {
            assertEquals("https://" + ip, HostTransport.checkedOrigin("https://" + ip));
        }
        for (String invalid : new String[]{"http://localhost:47832", "https://user@host",
                "https://8.8.8.8", "https://192.168.1.1.nip.io", "https://daymark.local", "https://127.0.0.1",
                "https://192.168.1.1/path", "https://192.168.1.1?q=x", "https://192.168.1.1#fragment",
                "https://3232235777","https://192.168.1","https://0300.0250.1.1","https://0xc0.0xa8.1.1",
                "https://172.15.255.255","https://172.32.0.1","https://100.128.0.1","https://100.63.255.255",
                "https://[::ffff:192.168.1.1]","https://192.168.1.01","https://192.168.256.1",
                "https://guest@192.168.1.1","https://192.168.1.1:","https://192.168.1.1:0","https://192.168.1.1:70000"}) {
            assertThrows(IllegalArgumentException.class, () -> HostTransport.checkedOrigin(invalid));
        }
        assertThrows(IllegalArgumentException.class, () -> HostTransport.checkedFingerprint("aa:bb"));
    }

    @Test public void recoveryUsesOnlyTrustedLocalNameAndPrivateNumericResults() throws Exception {
        String original = "https://10.0.0.8:47832";
        List<String> cached = List.of("10.0.0.8", "172.20.1.12", "169.254.1.1", "255.255.255.255", "1.1.1.1");
        AtomicReference<String> queried = new AtomicReference<>();
        InetAddress[] answers = { InetAddress.getByName("::1"), InetAddress.getByName("192.168.1.44") };
        assertEquals(List.of("https://192.168.1.44:47832","https://172.20.1.12:47832"),
                RecoveryAddresses.candidates(original, "Office-PC.local", cached, name -> { queried.set(name); return answers; }));
        assertEquals("office-pc.local.", queried.get());
        InetAddress[] mixed = {answers[1], InetAddress.getByName("8.8.8.8")};
        assertEquals(List.of("https://172.20.1.12:47832"),
                RecoveryAddresses.candidates(original, "office-pc.local", cached, name -> mixed));
        for (String invalid : List.of("untrusted.example", "sub.name.local", "a..local", "-bad.local","localhost","")) {
            assertEquals(List.of("https://172.20.1.12:47832"),
                    RecoveryAddresses.candidates(original, invalid, cached, name -> { throw new AssertionError("unexpected DNS"); }));
        }
        assertEquals(List.of("https://172.20.1.12:47832"),
                RecoveryAddresses.candidates(original, "laptop.local", cached, name -> { throw new IOException("mDNS offline"); }));
    }

    private static HostTransport.Reply loopback(String origin, String path, String fingerprint) throws Exception {
        var connection = (HttpsURLConnection) URI.create(origin + path).toURL().openConnection(Proxy.NO_PROXY);
        return HostTransport.exchange(connection, fingerprint, "synthetic-token", "GET", "", 1500, 2500);
    }

    @Test public void mobilePermissionsAllowOnlyLedgerOperations() {
        assertTrue(HostTransport.isLedgerRequest("PUT", "/api/entries/txn_10-22"));
        assertTrue(HostTransport.isLedgerRequest("POST", "/api/import"));
        assertTrue(HostTransport.isLedgerRequest("PUT", "/api/restore/entry-1"));
        assertFalse(HostTransport.isLedgerRequest("DELETE", "/api/restore/entry-1"));
        assertFalse(HostTransport.isLedgerRequest("PUT", "/api/restore/../agent"));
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
            assertThrows(IllegalArgumentException.class, () -> HostTransport.checkedOrigin(origin));
            assertThrows(IOException.class, () -> loopback(origin, "/api/state", "a".repeat(64)));
            assertEquals(0, hits.get());
            var ok = loopback(origin, "/api/state", fingerprint);
            assertEquals(200, ok.status);
            assertEquals("{\"entries\":[]}", ok.json);
            assertEquals("Bearer synthetic-token", authorization.get());
            assertEquals(502, loopback(origin, "/redirect", fingerprint).status);
            assertEquals(1, hits.get());
        }
    }
}
