package co.huggingface.agentmanager;

import android.app.Dialog;
import android.content.SharedPreferences;
import android.content.Intent;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import android.net.Uri;
import java.nio.charset.StandardCharsets;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.webkit.*;
import android.widget.*;
import androidx.security.crypto.EncryptedSharedPreferences;
import androidx.security.crypto.MasterKey;
import com.getcapacitor.*;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.net.URL;
import javax.net.ssl.HttpsURLConnection;

@CapacitorPlugin(name = "Space")
public class SpacePlugin extends Plugin {
    private Dialog screen;
    private WebView page;
    private ValueCallback<Uri[]> pending;
    private ActivityResultLauncher<Intent> picker;

    @Override public void load() {
        picker = getBridge().registerForActivityResult(new ActivityResultContracts.StartActivityForResult(), result -> {
            if (pending == null) return;
            Uri[] files = WebChromeClient.FileChooserParams.parseResult(result.getResultCode(), result.getData());
            if (files != null) {
                for (Uri file : files) {
                    if (!"content".equals(file.getScheme()) ||
                            (getContext().getPackageName() + ".fileprovider").equals(file.getAuthority())) {
                        files = null;
                        break;
                    }
                }
            }
            pending.onReceiveValue(files);
            pending = null;
        });
    }

    private String origin(PluginCall call) {
        String value = call.getString("origin", "");
        if (value.matches("https://[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.hf\\.space")) return value;
        call.reject("Invalid Space");
        return null;
    }

    private SharedPreferences storage() throws Exception {
        MasterKey key = new MasterKey.Builder(getContext()).setKeyScheme(MasterKey.KeyScheme.AES256_GCM).build();
        return EncryptedSharedPreferences.create(getContext(), "hub", key,
                EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
                EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM);
    }

    // Only the bundled launcher has this bridge. Remote views never receive it.
    @PluginMethod
    public void vault(PluginCall call) {
        try {
            SharedPreferences prefs = storage();
            String value = call.getString("value");
            JSObject result = new JSObject();
            if (value == null) result.put("value", prefs.getString("session", ""));
            else {
                SharedPreferences.Editor edit = prefs.edit();
                if (value.isEmpty()) edit.remove("session");
                else edit.putString("session", value);
                if (!edit.commit()) { call.reject("Storage unavailable"); return; }
            }
            call.resolve(result);
        } catch (Exception ignored) { call.reject("Keystore unavailable"); }
    }

    @PluginMethod
    public void browser(PluginCall call) {
        Uri url = Uri.parse(call.getString("url", ""));
        if (!"https".equals(url.getScheme()) || !("huggingface.co".equals(url.getEncodedAuthority()) ||
                "hf.co".equals(url.getEncodedAuthority()))) { call.reject("Invalid URL"); return; }
        try {
            getActivity().startActivity(new Intent(Intent.ACTION_VIEW, url).addCategory(Intent.CATEGORY_BROWSABLE));
            call.resolve();
        } catch (Exception ignored) { call.reject("Browser unavailable"); }
    }

    @PluginMethod
    public void oauth(PluginCall call) {
        String endpoint = call.getString("endpoint", "");
        if (!"device".equals(endpoint) && !"token".equals(endpoint)) { call.reject("Invalid endpoint"); return; }
        android.os.AsyncTask.THREAD_POOL_EXECUTOR.execute(() -> {
            HttpsURLConnection connection = null;
            try {
                connection = (HttpsURLConnection) new URL("https://huggingface.co/oauth/" + endpoint).openConnection();
                connection.setInstanceFollowRedirects(false);
                connection.setUseCaches(false);
                connection.setConnectTimeout(8000);
                connection.setReadTimeout(15000);
                connection.setRequestMethod("POST");
                connection.setRequestProperty("Content-Type", "application/x-www-form-urlencoded");
                connection.setDoOutput(true);
                byte[] form = call.getString("form", "").getBytes(StandardCharsets.UTF_8);
                connection.setFixedLengthStreamingMode(form.length);
                try (java.io.OutputStream out = connection.getOutputStream()) { out.write(form); }
                int status = connection.getResponseCode();
                if (status != 200 && status != 400) { call.reject("OAuth unavailable"); return; }
                try (java.io.InputStream body = status == 200 ? connection.getInputStream() : connection.getErrorStream();
                     java.util.Scanner reader = new java.util.Scanner(body, "UTF-8")) {
                    JSObject result = new JSObject();
                    result.put("body", reader.useDelimiter("\\A").next());
                    call.resolve(result);
                }
            } catch (Exception ignored) { call.reject("OAuth unavailable"); }
            finally { if (connection != null) connection.disconnect(); }
        });
    }

    private String credential(PluginCall call) {
        String value = call.getString("jwt", "");
        if (value.matches("[a-zA-Z0-9._-]+")) return "spaces-jwt=" + value;
        call.reject("Invalid session");
        return null;
    }

    @PluginMethod
    public void probe(PluginCall call) {
        String site = origin(call);
        if (site == null) return;
        String cookie = credential(call);
        if (cookie == null) return;
        android.os.AsyncTask.THREAD_POOL_EXECUTOR.execute(() -> {
            int status = 0;
            HttpsURLConnection connection = null;
            try {
                connection = (HttpsURLConnection) new URL(site + "/api/health").openConnection();
                connection.setInstanceFollowRedirects(false);
                connection.setUseCaches(false);
                connection.setConnectTimeout(8000);
                connection.setReadTimeout(10000);
                connection.setRequestProperty("Cookie", cookie);
                status = connection.getResponseCode();
            } catch (Exception ignored) {
                // Offline. Never log credentials or upstream responses.
            } finally {
                if (connection != null) connection.disconnect();
            }
            JSObject result = new JSObject();
            result.put("status", status);
            call.resolve(result);
        });
    }

    private String activeSite;
    private static final String COOKIE_FLAGS = "; Path=/; Secure; HttpOnly; SameSite=None";

    private void finish(boolean failed) {
        if (screen == null) return;
        screen.dismiss();
        screen = null;
        if (pending != null) pending.onReceiveValue(null);
        pending = null;
        CookieManager.getInstance().setCookie(activeSite, "spaces-jwt=; Max-Age=0" + COOKIE_FLAGS, null);
        activeSite = null;
        page.stopLoading();
        page.destroy();
        page = null;
        JSObject event = new JSObject();
        event.put("failed", failed);
        notifyListeners("closed", event);
    }

    @PluginMethod
    public void close(PluginCall call) {
        getActivity().runOnUiThread(() -> { finish(false); call.resolve(); });
    }

    private boolean internal(String site, Uri url) {
        return "https".equals(url.getScheme()) && ("huggingface.co".equals(url.getEncodedAuthority()) ||
                site.equals("https://" + url.getEncodedAuthority()));
    }

    // Deliberately a separate WebView. No JavaScript interface, local files or mixed content.
    @PluginMethod
    public void open(PluginCall call) {
        String site = origin(call);
        if (site == null) return;
        String cookie = credential(call);
        if (cookie == null) return;
        getActivity().runOnUiThread(() -> {
            if (screen != null) { call.reject("Already open"); return; }
            activeSite = site;
            screen = new Dialog(getActivity(), android.R.style.Theme_DeviceDefault_NoActionBar) {
                @Override public void onBackPressed() {
                    if (page.canGoBack()) page.goBack();
                    else finish(false);
                }
            };
            screen.getWindow().setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE);
            LinearLayout layout = new LinearLayout(getActivity());
            layout.setOrientation(LinearLayout.VERTICAL);
            Button close = new Button(getActivity());
            close.setText("Switch Space");
            close.setOnClickListener(v -> finish(false));
            layout.addView(close, -1, -2);
            WebView view = new WebView(getActivity());
            page = view;
            layout.addView(view, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1));
            WebSettings settings = view.getSettings();
            settings.setJavaScriptEnabled(true);
            settings.setDomStorageEnabled(true);
            settings.setAllowFileAccess(false);
            settings.setAllowContentAccess(false);
            settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
            view.setWebChromeClient(new WebChromeClient() {
                @Override public boolean onShowFileChooser(WebView v, ValueCallback<Uri[]> callback, FileChooserParams params) {
                    if (pending != null) return false;
                    pending = callback;
                    try {
                        picker.launch(params.createIntent());
                    } catch (android.content.ActivityNotFoundException ignored) {
                        pending = null;
                        return false;
                    }
                    return true;
                }
            });
            view.setWebViewClient(new WebViewClient() {
                private boolean navigate(Uri dest) {
                    if (internal(site, dest)) return false;
                    if ("http".equals(dest.getScheme()) || "https".equals(dest.getScheme())) {
                        JSObject event = new JSObject();
                        event.put("url", dest.toString());
                        notifyListeners("external", event);
                    }
                    return true;
                }
                @Override public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest req) {
                    return req.isForMainFrame() && navigate(req.getUrl());
                }
                @Override public boolean shouldOverrideUrlLoading(WebView v, String dest) {
                    return navigate(Uri.parse(dest));
                }
                @Override public void onReceivedError(WebView v, WebResourceRequest req, WebResourceError err) {
                    if (v == page && req.isForMainFrame()) finish(true);
                }
                @Override public void onReceivedHttpError(WebView v, WebResourceRequest req, WebResourceResponse res) {
                    if (v == page && req.isForMainFrame() && res.getStatusCode() >= 400) finish(true);
                }
            });
            screen.setContentView(layout);
            screen.show();
            CookieManager.getInstance().setCookie(site, cookie + COOKIE_FLAGS, accepted -> {
                if (page != view) { call.reject("Closed"); return; }
                if (!accepted) { finish(true); call.reject("Session unavailable"); return; }
                view.loadUrl(site);
                call.resolve();
            });
        });
    }

    @Override protected void handleOnDestroy() {
        if (screen != null) finish(false);
    }
}
