package app.daymark.budget;

import static org.junit.Assert.*;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.URI;
import java.security.cert.Certificate;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import javax.net.ssl.HttpsURLConnection;
import org.junit.Test;

public class AppUpdatesTest {
    private static final String OFFICIAL = "https://github.com/Church54711/daymark/releases/download/v1.10.0/Daymark-Android.apk";

    @Test public void idleIsOfflineAndOnlyCheckedNewerVersionMayOpen() throws IOException {
        AtomicInteger calls = new AtomicInteger();
        AtomicReference<AppUpdates.Release> response = new AtomicReference<>(
                new AppUpdates.Release("v1.10.0", true, List.of(OFFICIAL)));
        AppUpdates updates = new AppUpdates("1.9.99", () -> { calls.incrementAndGet(); return response.get(); });
        assertEquals("idle", updates.idle().state);
        assertEquals("1.9.99", updates.idle().currentVersion);
        assertEquals(0, calls.get());
        assertThrows(IllegalStateException.class, () -> updates.verifiedDownload("1.10.0"));
        assertThrows(IllegalArgumentException.class, () -> updates.verifiedDownload("not a version"));
        AppUpdates.Status checked = updates.check();
        assertEquals("available", checked.state);
        assertEquals("1.10.0", checked.latestVersion);
        assertEquals(1, calls.get());
        assertEquals(OFFICIAL, updates.verifiedDownload("1.10.0"));
        assertThrows(IllegalStateException.class, () -> updates.verifiedDownload("2.0.0"));
        assertEquals(OFFICIAL, updates.verifiedDownload("1.10.0"));
        assertEquals(1, calls.get());
        response.set(new AppUpdates.Release("v1.9.99", true, List.of()));
        assertEquals("current", updates.check().state);
        assertThrows(IllegalStateException.class, () -> updates.verifiedDownload("1.10.0"));
        response.set(new AppUpdates.Release("v1.8.50", true, List.of()));
        assertEquals("current", updates.check().state);
    }

    @Test public void rejectsUnstableMalformedOrMisdirectedDownloads() {
        for (var bad : List.of(
                new AppUpdates.Release("v1.10.0", false, List.of(OFFICIAL)),
                new AppUpdates.Release("v1.10.0-rc.1", true, List.of(OFFICIAL)),
                new AppUpdates.Release("v01.10.0", true, List.of(OFFICIAL)),
                new AppUpdates.Release("1.10.0", true, List.of(OFFICIAL)),
                new AppUpdates.Release("v1.10.0", true, List.of()),
                new AppUpdates.Release("v1.10.0", true, List.of(OFFICIAL,OFFICIAL)),
                new AppUpdates.Release("v1.10.0", true, List.of(OFFICIAL.replace("github.com","github.com.example"))),
                new AppUpdates.Release("v1.10.0", true, List.of(OFFICIAL.replace("/v1.10.0/","/v1.9.0/"))),
                new AppUpdates.Release("v1.10.0", true, List.of(OFFICIAL.replace("Church54711/daymark","another/repo"))),
                new AppUpdates.Release("v1.10.0", true, List.of(OFFICIAL + "?redirect=elsewhere")))) {
            var updates = new AppUpdates("1.0.1", () -> bad);
            assertThrows(IOException.class, updates::check);
            assertThrows(IllegalStateException.class, () -> updates.verifiedDownload("1.10.0"));
        }
    }

    @Test public void failedRefreshClearsPreviousOffer() throws IOException {
        AtomicInteger count = new AtomicInteger();
        var updates = new AppUpdates("1.0.1", () -> {
            if (count.incrementAndGet() > 1) throw new IOException("offline fixture");
            return new AppUpdates.Release("v1.10.0", true, List.of(OFFICIAL));
        });
        updates.check();
        assertThrows(IOException.class, updates::check);
        assertThrows(IllegalStateException.class, () -> updates.verifiedDownload("1.10.0"));
    }

    @Test public void checksSendOnlyPublicHeadersAndRejectRedirectsOrOversizedResponses() throws Exception {
        FakeHttps ok = new FakeHttps(200, "{}".getBytes(java.nio.charset.StandardCharsets.UTF_8));
        assertEquals("{}", AppUpdates.fetch(ok));
        assertEquals("GET", ok.getRequestMethod());
        assertFalse(ok.getInstanceFollowRedirects());
        assertFalse(ok.getUseCaches());
        assertTrue(ok.getConnectTimeout() > 0 && ok.getReadTimeout() > 0);
        assertEquals(Map.of("Accept",List.of("application/vnd.github+json"),"User-Agent",List.of("Daymark-Android-Updates")),
                ok.getRequestProperties());
        assertTrue(ok.closed);
        for (int code : List.of(301,302,307,401,403,404,429,500)) {
            FakeHttps error = new FakeHttps(code, new byte[0]);
            assertThrows(IOException.class, () -> AppUpdates.fetch(error));
            assertFalse(error.read);
            assertTrue(error.closed);
        }
        FakeHttps large = new FakeHttps(200, new byte[AppUpdates.MAX_BYTES + 1]);
        assertThrows(IOException.class, () -> AppUpdates.fetch(large));
        assertTrue(large.closed);
        FakeHttps declared = new FakeHttps(200, new byte[0]);
        declared.length = Long.MAX_VALUE;
        assertThrows(IOException.class, () -> AppUpdates.fetch(declared));
        assertFalse(declared.read);
    }

    private static class FakeHttps extends HttpsURLConnection {
        final int response;
        final byte[] body;
        boolean closed, read;
        long length = -1;
        FakeHttps(int response, byte[] body) throws Exception {
            super(URI.create(AppUpdates.LATEST).toURL()); this.response = response; this.body = body;
        }
        @Override public int getResponseCode() { return response; }
        @Override public long getContentLengthLong() { return length; }
        @Override public InputStream getInputStream() { read = true; return new ByteArrayInputStream(body); }
        @Override public void disconnect() { closed = true; }
        @Override public boolean usingProxy() { return false; }
        @Override public void connect() { throw new AssertionError("Live connection attempted"); }
        @Override public String getCipherSuite() { return null; }
        @Override public Certificate[] getLocalCertificates() { return null; }
        @Override public Certificate[] getServerCertificates() { return null; }
    }
}
