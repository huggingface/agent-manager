package co.huggingface.agentmanager;

import android.app.AlertDialog;
import android.app.Dialog;
import android.content.SharedPreferences;
import android.content.Intent;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import android.net.Uri;
import android.text.InputType;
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

    private SharedPreferences vault() throws Exception {
        MasterKey key = new MasterKey.Builder(getContext()).setKeyScheme(MasterKey.KeyScheme.AES256_GCM).build();
        return EncryptedSharedPreferences.create(getContext(), "wake", key,
                EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
                EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM);
    }

    // No token crosses the Capacitor bridge, even on first entry.
    @PluginMethod
    public void token(PluginCall call) {
        String site = origin(call);
        if (site == null) return;
        if (call.getBoolean("clear", false)) {
            store(call, site, "");
            return;
        }
        getActivity().runOnUiThread(() -> {
            EditText field = new EditText(getActivity());
            field.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD);
            field.setSaveEnabled(false);
            field.setHint("hf_…");
            AlertDialog prompt = new AlertDialog.Builder(getActivity())
                .setTitle("Wake token")
                .setMessage("Only for " + site + "/api/health. Leave blank to remove. Sign in separately in the web view.")
                .setView(field)
                .setNegativeButton("Cancel", (dialog, which) -> call.resolve())
                .setOnCancelListener(dialog -> call.resolve())
                .setPositiveButton("Save", (dialog, which) -> store(call, site, field.getText().toString().trim()))
                .create();
            prompt.getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
            prompt.show();
        });
    }

    private void store(PluginCall call, String site, String value) {
        try {
            SharedPreferences.Editor edit = vault().edit();
            if (value.isEmpty()) edit.remove(site);
            else if (value.matches("hf_[A-Za-z0-9]+")) edit.putString(site, value);
            else { call.reject("Invalid token"); return; }
            if (edit.commit()) call.resolve();
            else call.reject("Storage unavailable");
        } catch (Exception ignored) { call.reject("Keystore unavailable"); }
    }

    @PluginMethod
    public void probe(PluginCall call) {
        String site = origin(call);
        if (site == null) return;
        android.os.AsyncTask.THREAD_POOL_EXECUTOR.execute(() -> {
            int status = 0;
            String token = null;
            try { token = vault().getString(site, null); } catch (Exception ignored) {}
            HttpsURLConnection connection = null;
            try {
                connection = (HttpsURLConnection) new URL(site + "/api/health").openConnection();
                connection.setInstanceFollowRedirects(false);
                connection.setUseCaches(false);
                connection.setConnectTimeout(8000);
                connection.setReadTimeout(10000);
                if (token != null) connection.setRequestProperty("Authorization", "Bearer " + token);
                status = connection.getResponseCode();
            } catch (Exception ignored) {
                // Offline. Never log credentials or upstream responses.
            } finally {
                if (connection != null) connection.disconnect();
            }
            JSObject result = new JSObject();
            result.put("status", status);
            result.put("authenticated", token != null);
            call.resolve(result);
        });
    }

    private void finish(boolean failed) {
        if (screen == null) return;
        screen.dismiss();
        screen = null;
        if (pending != null) pending.onReceiveValue(null);
        pending = null;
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
        String url = call.getString("url", "");
        if (!internal(site, Uri.parse(url))) { call.reject("Invalid URL"); return; }
        getActivity().runOnUiThread(() -> {
            if (screen != null) { call.reject("Already open"); return; }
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
                    if (v == page && req.isForMainFrame() && res.getStatusCode() >= 500) finish(true);
                }
            });
            screen.setContentView(layout);
            screen.show();
            view.loadUrl(url);
            call.resolve();
        });
    }

    @Override protected void handleOnDestroy() {
        if (screen != null) finish(false);
    }
}
