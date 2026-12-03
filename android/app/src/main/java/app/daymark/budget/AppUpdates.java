package app.daymark.budget;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.TimeUnit;
import java.util.regex.Pattern;
import javax.net.ssl.HttpsURLConnection;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** Reads release metadata using public HTTPS. Device credentials never enter this component. */
final class AppUpdates {
    static final String LATEST = "https://api.github.com/repos/Church54711/daymark/releases/latest";
    static final String DOWNLOAD = "https://github.com/Church54711/daymark/releases/download/";
    static final String APK = "Daymark-Android.apk";
    static final int MAX_BYTES = 512 * 1024;
    private static final Pattern VERSION = Pattern.compile("(0|[1-9][0-9]{0,8})\\.(0|[1-9][0-9]{0,8})\\.(0|[1-9][0-9]{0,8})");

    interface Source { Release latest() throws IOException; }
    static final class Release {
        final String tag;
        final boolean stable;
        final List<String> apkUrls;
        Release(String tag, boolean stable, List<String> apkUrls) {
            this.tag = tag;
            this.stable = stable;
            this.apkUrls = apkUrls;
        }
    }
    static final class Status {
        final String currentVersion, latestVersion, state;
        Status(String currentVersion, String latestVersion, String state) {
            this.currentVersion = currentVersion;
            this.latestVersion = latestVersion;
            this.state = state;
        }
        String json() throws JSONException {
            return new JSONObject().put("currentVersion", currentVersion)
                    .put("latestVersion", latestVersion).put("state", state).toString();
        }
    }

    private final String installed;
    private final Source source;
    private String offered;

    AppUpdates(String installed, Source source) {
        if (installed == null || !VERSION.matcher(installed).matches()) throw new IllegalArgumentException("Invalid installed Daymark version.");
        this.installed = installed;
        this.source = source;
    }

    Status idle() { return new Status(installed, null, "idle"); }

    // Called on the update worker, including install authorization. A failed or
    // superseded check cannot authorize a download previously offered by the UI.
    Status check() throws IOException {
        offered = null;
        Release release = source.latest();
        if (!release.stable || release.tag == null || !release.tag.startsWith("v")
                || !VERSION.matcher(release.tag.substring(1)).matches()) {
            throw new IOException("GitHub did not return a stable, numbered Daymark release.");
        }
        String latest = release.tag.substring(1);
        if (compare(latest, installed) <= 0) return new Status(installed, latest, "current");
        if (release.apkUrls.size() != 1 || !officialAsset(latest).equals(release.apkUrls.get(0))) {
            throw new IOException("This release does not contain the expected official Daymark Android download.");
        }
        offered = latest;
        return new Status(installed, latest, "available");
    }

    String verifiedDownload(String version) {
        if (version == null || !VERSION.matcher(version).matches()) {
            throw new IllegalArgumentException("Supply a valid update version.");
        }
        if (offered == null || !offered.equals(version)) {
            throw new IllegalStateException("Check for updates again before downloading this version.");
        }
        return officialAsset(offered);
    }

    private static int compare(String left, String right) {
        String[] a = left.split("\\."), b = right.split("\\.");
        for (int i = 0; i < 3; i++) {
            int delta = Integer.compare(Integer.parseInt(a[i]), Integer.parseInt(b[i]));
            if (delta != 0) return delta;
        }
        return 0;
    }

    private static String officialAsset(String version) { return DOWNLOAD + "v" + version + "/" + APK; }

    static Release github() throws IOException {
        HttpsURLConnection conn = (HttpsURLConnection) URI.create(LATEST).toURL().openConnection();
        String metadata = fetch(conn);
        try {
            JSONObject release = new JSONObject(metadata);
            if (!(release.get("draft") instanceof Boolean) || !(release.get("prerelease") instanceof Boolean)) {
                throw new JSONException("Missing release status");
            }
            boolean stable = !release.getBoolean("draft") && !release.getBoolean("prerelease");
            JSONArray assets = release.getJSONArray("assets");
            List<String> urls = new ArrayList<>();
            for (int i = 0; i < assets.length(); i++) {
                JSONObject asset = assets.getJSONObject(i);
                if (APK.equals(asset.optString("name"))) urls.add(asset.optString("browser_download_url"));
            }
            return new Release(release.getString("tag_name"), stable, urls);
        } catch (JSONException e) {
            throw new IOException("GitHub returned incomplete release information. Try again later.", e);
        }
    }

    static String fetch(HttpsURLConnection conn) throws IOException {
        try {
            conn.setInstanceFollowRedirects(false);
            conn.setUseCaches(false);
            conn.setConnectTimeout(4500);
            conn.setReadTimeout(7500);
            conn.setRequestMethod("GET");
            conn.setRequestProperty("Accept", "application/vnd.github+json");
            conn.setRequestProperty("User-Agent", "Daymark-Android-Updates");
            int code = conn.getResponseCode();
            if (code == 403 || code == 429) throw new IOException("GitHub's update check limit was reached. Try again later.");
            if (code == 404) throw new IOException("There is no public Daymark release available to check.");
            if (code != 200) throw new IOException("GitHub could not provide release information (HTTP " + code + ").");
            if (conn.getContentLengthLong() > MAX_BYTES) throw tooLarge();
            long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(10);
            try (InputStream input = conn.getInputStream(); ByteArrayOutputStream out = new ByteArrayOutputStream()) {
                byte[] buffer = new byte[8192];
                for (int n; (n = input.read(buffer)) != -1;) {
                    if (out.size() + n > MAX_BYTES) throw tooLarge();
                    if (System.nanoTime() - deadline > 0) throw new IOException("GitHub's update check timed out.");
                    out.write(buffer, 0, n);
                }
                return out.toString(StandardCharsets.UTF_8.name());
            }
        } finally { conn.disconnect(); }
    }

    private static IOException tooLarge() { return new IOException("GitHub returned too much release information."); }
}
