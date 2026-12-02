package app.daymark.budget;

import android.app.Activity;
import android.app.UiModeManager;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.res.Configuration;
import android.graphics.Color;
import android.graphics.drawable.ColorDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.view.View;
import android.view.Window;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.util.Collections;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import javax.net.ssl.SSLException;
import org.json.JSONException;
import org.json.JSONObject;

public final class DaymarkActivity extends Activity {
    private static final String ASSET_HOST = "appassets.androidplatform.net";
    private static final String INDEX = "https://" + ASSET_HOST + "/index.html";
    private static final int PICK_FILE = 10;
    private static final int SAVE_FILE = 11;
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private FrameLayout frame;
    private WebView web;
    private String appearance;
    private PairingStore vault;
    private volatile JSONObject pendingPair;
    private ValueCallback<Uri[]> picker;
    private String saveId;
    private String saveBody;

    @Override public void onCreate(Bundle savedInstanceState) {
        appearance = getSharedPreferences("appearance", MODE_PRIVATE).getString("mode", "system");
        setTheme(isDark() ? R.style.DaymarkDark : R.style.DaymarkLight);
        super.onCreate(savedInstanceState);
        vault = new PairingStore(this);
        takePairIntent(getIntent());
        frame = new FrameLayout(this);
        if (Build.VERSION.SDK_INT >= 30) {
            getWindow().setDecorFitsSystemWindows(false);
            frame.setOnApplyWindowInsetsListener((view, insets) -> {
                android.graphics.Insets bars = insets.getInsets(WindowInsets.Type.systemBars()
                        | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
                view.setPadding(bars.left, bars.top, bars.right, bars.bottom);
                return WindowInsets.CONSUMED;
            });
        }
        web = new WebView(this);
        if (Build.VERSION.SDK_INT >= 29) frame.setForceDarkAllowed(false);
        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setAllowFileAccessFromFileURLs(false);
        settings.setAllowUniversalAccessFromFileURLs(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setJavaScriptCanOpenWindowsAutomatically(false);
        settings.setSupportMultipleWindows(false);
        web.setWebViewClient(new BundledContent());
        web.setWebChromeClient(new FileChooser());
        WebView.setWebContentsDebuggingEnabled(false);
        web.addJavascriptInterface(new Bridge(), "PocketAndroid");
        frame.addView(web);
        setContentView(frame);
        paintAppearance();
        web.loadUrl(INDEX);
    }

    private boolean systemDark() {
        // In System mode there is no app night override. Android updates the
        // activity configuration (including after clearing an explicit override).
        return (getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK)
                == Configuration.UI_MODE_NIGHT_YES;
    }

    private boolean isDark() {
        return "dark".equals(appearance) || ("system".equals(appearance) && systemDark());
    }

    private void changeAppearance(String mode) {
        if (mode.equals(appearance) || isFinishing() || isDestroyed()) return;
        appearance = mode;
        getSharedPreferences("appearance", MODE_PRIVATE).edit().putString("mode", mode).apply();
        if (Build.VERSION.SDK_INT >= 31) {
            // The platform remembers this for the next cold-start splash. AUTO clears
            // the package's explicit light/dark resource override and follows the device.
            int night = switch (mode) {
                case "dark" -> UiModeManager.MODE_NIGHT_YES;
                case "light" -> UiModeManager.MODE_NIGHT_NO;
                default -> UiModeManager.MODE_NIGHT_AUTO;
            };
            getSystemService(UiModeManager.class).setApplicationNightMode(night);
        }
        paintAppearance();
    }

    private void paintAppearance() {
        boolean dark = isDark();
        setTheme(dark ? R.style.DaymarkDark : R.style.DaymarkLight);
        int page = getColor(dark ? R.color.daymark_dark_page : R.color.daymark_light_page);
        Window window = getWindow();
        window.setBackgroundDrawable(new ColorDrawable(page));
        frame.setBackgroundColor(page);
        web.setBackgroundColor(page);
        int barColor = Build.VERSION.SDK_INT >= 30 ? Color.TRANSPARENT : page;
        window.setStatusBarColor(barColor);
        window.setNavigationBarColor(barColor);
        if (Build.VERSION.SDK_INT >= 29) {
            window.setNavigationBarContrastEnforced(false);
            window.setStatusBarContrastEnforced(false);
        }
        if (Build.VERSION.SDK_INT >= 30) {
            int lightBarFlags = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
                    | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
            WindowInsetsController insets = window.getInsetsController();
            if (insets != null) insets.setSystemBarsAppearance(dark ? 0 : lightBarFlags, lightBarFlags);
        } else {
            View decor = window.getDecorView();
            int flags = View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
            int current = decor.getSystemUiVisibility();
            decor.setSystemUiVisibility(dark ? current & ~flags : current | flags);
        }
    }

    @Override public void onConfigurationChanged(Configuration config) {
        super.onConfigurationChanged(config);
        if (web == null) return;
        paintAppearance();
        web.evaluateJavascript("window.dispatchEvent(new Event('daymark-system-appearance'))", null);
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        if (takePairIntent(intent) && web != null) notifyPairIntent();
    }

    private boolean takePairIntent(Intent intent) {
        Uri link = intent == null ? null : intent.getData();
        if (link == null || !Intent.ACTION_VIEW.equals(intent.getAction())
                || !"daymark".equals(link.getScheme()) || !"pair".equals(link.getHost())) return false;
        try {
            JSONObject values = new JSONObject();
            for (String field : new String[]{"url", "fingerprint", "code"}) {
                String value = link.getQueryParameter(field);
                if (value == null || value.length() > 1024) return false;
                values.put(field, value);
            }
            pendingPair = checkedPair(values);
            return true;
        } catch (JSONException | IllegalArgumentException ignored) {
            return false;
        }
    }

    private void notifyPairIntent() {
        web.evaluateJavascript("window.dispatchEvent(new Event('daymark-pair-intent'))", null);
    }

    private static JSONObject checkedPair(JSONObject body) throws JSONException {
        String code = body.optString("code", "").trim();
        if (!code.matches("[a-zA-Z0-9-]{4,32}")) {
            throw new IllegalArgumentException("Enter the pairing code shown on your computer.");
        }
        return new JSONObject().put("url", HostTransport.checkedOrigin(body.optString("url", "")))
                .put("fingerprint", HostTransport.checkedFingerprint(body.optString("fingerprint", "")))
                .put("code", code);
    }

    private final class BundledContent extends WebViewClient {
        @Override public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest request) {
            Uri target = request.getUrl();
            return !(request.isForMainFrame() && target.getFragment() != null
                    && INDEX.equals(target.buildUpon().fragment(null).build().toString()));
        }

        @Override public WebResourceResponse shouldInterceptRequest(WebView v, WebResourceRequest request) {
            Uri uri = request.getUrl();
            String path = uri.getPath();
            if (!"https".equals(uri.getScheme()) || !ASSET_HOST.equals(uri.getEncodedAuthority())
                    || !"GET".equals(request.getMethod()) || path == null || !path.startsWith("/")
                    || path.contains("..") || path.contains("\\") || path.startsWith("//")) return missing();
            path = path.length() == 1 ? "index.html" : path.substring(1);
            try {
                InputStream input = getAssets().open(path);
                Map<String,String> headers = new HashMap<>();
                headers.put("X-Content-Type-Options", "nosniff");
                headers.put("Cache-Control", "no-cache");
                headers.put("Content-Security-Policy", "default-src 'self'; script-src 'self'; "
                        + "worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; "
                        + "img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' blob:; "
                        + "object-src 'none'; frame-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
                return new WebResourceResponse(mimeType(path), null, 200, "OK", headers, input);
            } catch (IOException ignored) { return missing(); }
        }

        @Override public void onPageFinished(WebView view, String url) {
            if (INDEX.equals(url) && pendingPair != null) notifyPairIntent();
        }

        private WebResourceResponse missing() {
            return new WebResourceResponse("text/plain", "UTF-8", 404, "Not Found",
                    Collections.emptyMap(), new ByteArrayInputStream(new byte[0]));
        }
    }

    private static String mimeType(String name) {
        String path = name.toLowerCase(Locale.ROOT);
        if (path.endsWith(".js") || path.endsWith(".mjs")) return "application/javascript";
        if (path.endsWith(".css")) return "text/css";
        if (path.endsWith(".html")) return "text/html";
        if (path.endsWith(".json") || path.endsWith(".webmanifest")) return "application/json";
        if (path.endsWith(".woff2")) return "font/woff2";
        if (path.endsWith(".woff")) return "font/woff";
        if (path.endsWith(".svg")) return "image/svg+xml";
        if (path.endsWith(".png")) return "image/png";
        if (path.endsWith(".jpg") || path.endsWith(".jpeg")) return "image/jpeg";
        if (path.endsWith(".webp")) return "image/webp";
        if (path.endsWith(".wasm")) return "application/wasm";
        return "application/octet-stream";
    }

    private final class Bridge {
        @JavascriptInterface public boolean systemDark() { return DaymarkActivity.this.systemDark(); }

        @JavascriptInterface public void setAppearance(String mode) {
            if ("system".equals(mode) || "light".equals(mode) || "dark".equals(mode)) {
                runOnUiThread(() -> changeAppearance(mode));
            }
        }

        @JavascriptInterface public void request(String id, String method, String path, String bodyJson) {
            if (id == null || id.length() > 128 || worker.isShutdown()) return;
            worker.execute(() -> {
                try {
                    if (bodyJson != null && bodyJson.length() > 32 * 1024 * 1024) {
                        respond(id, 413, error("This request is too large."));
                        return;
                    }
                    String body = bodyJson == null || bodyJson.isEmpty() ? "{}" : bodyJson;
                    if ("/native/export".equals(path) && "POST".equals(method)) {
                        JSONObject document = new JSONObject(body);
                        runOnUiThread(() -> startSave(id, document));
                        return;
                    }
                    HostTransport.Reply reply = route(method, path, body);
                    respond(id, reply.status, reply.json);
                } catch (IllegalArgumentException | JSONException e) {
                    respond(id, 400, error(e instanceof IllegalArgumentException ? e.getMessage() : "Invalid request details."));
                } catch (SSLException e) {
                    respond(id, 495, error("Daymark couldn't verify this computer's certificate. Check the fingerprint in the Windows app."));
                } catch (GeneralSecurityException e) {
                    respond(id, 500, error("Android couldn't unlock the saved pairing. Reconnect this device."));
                } catch (IOException e) {
                    respond(id, 0, error("Can't reach Daymark. Check that Windows is open and both devices use the same network."));
                }
            });
        }
    }

    private HostTransport.Reply route(String method, String path, String body)
            throws GeneralSecurityException, IOException, JSONException {
        if ("GET".equals(method) && "/native/pair-intent".equals(path)) {
            JSONObject intent = pendingPair;
            return json(200, intent == null ? new JSONObject() : intent);
        }
        if ("POST".equals(method) && "/native/unpair".equals(path)) {
            vault.clear();
            pendingPair = null;
            return json(200, status(null));
        }
        if ("POST".equals(method) && "/native/pair".equals(path)) {
            JSONObject details = checkedPair(new JSONObject(body));
            String origin = details.getString("url");
            String pin = details.getString("fingerprint");
            JSONObject redeem = new JSONObject().put("code", details.getString("code")).put("name", Build.MODEL);
            HostTransport.Reply reply = HostTransport.send(origin, pin, null, "POST", "/api/pair/redeem", redeem.toString());
            if (reply.status / 100 != 2) return reply;
            String token = new JSONObject(reply.json).getString("token");
            if (token.isEmpty()) return new HostTransport.Reply(502, error("The computer returned an invalid pairing."));
            JSONObject credentials = new JSONObject().put("url", origin).put("fingerprint", pin).put("token", token);
            vault.save(credentials);
            pendingPair = null;
            return json(200, status(credentials));
        }
        JSONObject credentials = vault.get();
        if ("GET".equals(method) && "/native/status".equals(path)) return json(200, status(credentials));
        if (path == null || !HostTransport.isLedgerRequest(method, path)) {
            return new HostTransport.Reply(404, error("This action is unavailable on Android."));
        }
        if (credentials == null) return new HostTransport.Reply(401, error("Pair this device with Daymark on Windows."));
        return HostTransport.send(credentials.getString("url"), credentials.getString("fingerprint"),
                credentials.getString("token"), method, path, body);
    }

    private static JSONObject status(JSONObject credentials) throws JSONException {
        JSONObject result = new JSONObject().put("paired", credentials != null);
        if (credentials != null) result.put("url", credentials.getString("url"))
                .put("fingerprint", credentials.getString("fingerprint"));
        return result;
    }

    private static HostTransport.Reply json(int status, JSONObject value) {
        return new HostTransport.Reply(status, value.toString());
    }

    private static String error(String message) {
        return "{\"error\":" + JSONObject.quote(message) + "}";
    }

    private void respond(String id, int status, String json) {
        runOnUiThread(() -> {
            if (web != null) web.evaluateJavascript("window.pocketNativeResult?.("
                    + JSONObject.quote(id) + "," + status + "," + JSONObject.quote(json) + ")", null);
        });
    }

    private final class FileChooser extends WebChromeClient {
        @Override public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback,
                                                  FileChooserParams params) {
            if (picker != null) picker.onReceiveValue(null);
            picker = callback;
            // Some banks export financial files as octet-stream or plain text.
            // Let the importer inspect the extension and content after the user chooses a file.
            Intent select = new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                    .setType("*/*").addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            try { startActivityForResult(select, PICK_FILE); }
            catch (ActivityNotFoundException e) { picker.onReceiveValue(null); picker = null; }
            return true;
        }
    }

    private void startSave(String id, JSONObject document) {
        if (saveId != null) { respond(id, 409, error("Finish the open Save dialog first.")); return; }
        String filename = document.optString("filename", "Daymark-backup.json");
        String mime = document.optString("mimeType", "application/json");
        if (!filename.matches("[A-Za-z0-9 ._-]{1,180}") || !("application/json".equals(mime) || "text/csv".equals(mime))) {
            respond(id, 400, error("Invalid export format.")); return;
        }
        saveId = id;
        saveBody = document.optString("text", "");
        Intent save = new Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                .setType(mime).putExtra(Intent.EXTRA_TITLE, filename);
        try { startActivityForResult(save, SAVE_FILE); }
        catch (ActivityNotFoundException e) {
            saveId = null; saveBody = null; respond(id, 500, error("Android's file picker is unavailable."));
        }
    }

    @Override protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        Uri uri = result == RESULT_OK && data != null ? data.getData() : null;
        if (uri != null && !"content".equals(uri.getScheme())) uri = null;
        if (request == PICK_FILE && picker != null) {
            picker.onReceiveValue(uri == null ? null : new Uri[]{uri});
            picker = null;
        } else if (request == SAVE_FILE && saveId != null) {
            final Uri target = uri;
            final String id = saveId;
            final String text = saveBody;
            saveId = null; saveBody = null;
            if (target == null) { respond(id, 400, error("Save canceled.")); return; }
            worker.execute(() -> {
                try (OutputStream out = getContentResolver().openOutputStream(target, "wt")) {
                    if (out == null) throw new IOException();
                    out.write(text.getBytes(StandardCharsets.UTF_8));
                } catch (IOException | SecurityException e) {
                    respond(id, 500, error("The file couldn't be saved to this location.")); return;
                }
                respond(id, 200, "{\"saved\":true}");
            });
        }
    }

    @Override public void onBackPressed() {
        if (web == null) { super.onBackPressed(); return; }
        web.evaluateJavascript("(()=>{const d=document.querySelector('dialog[open]');"
                + "if(d){d.dispatchEvent(new Event('cancel',{cancelable:true}))&&d.close();return true;}return false;})()", result -> {
            if (!"true".equals(result)) {
                if (web != null && web.canGoBack()) web.goBack(); else super.onBackPressed();
            }
        });
    }

    @Override protected void onDestroy() {
        if (picker != null) { picker.onReceiveValue(null); picker = null; }
        worker.shutdownNow();
        if (web != null) {
            web.removeJavascriptInterface("PocketAndroid");
            web.destroy(); web = null;
        }
        super.onDestroy();
    }
}
