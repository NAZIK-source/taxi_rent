package kz.taxirent.app;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.graphics.Bitmap;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.Uri;
import android.net.http.SslError;
import android.os.Build;
import android.os.Bundle;
import android.view.View;
import android.view.WindowInsets;
import android.window.OnBackInvokedCallback;
import android.window.OnBackInvokedDispatcher;
import android.webkit.CookieManager;
import android.webkit.SslErrorHandler;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.TextView;
import android.widget.Toast;

import java.util.Locale;

/**
 * Оболочка для сайта https://taxirent.kz: один WebView, тот же аккаунт, API и БД.
 * Только HTTPS; JavaScript-мостов (addJavascriptInterface) нет; ссылки на WhatsApp, Telegram, телефон и сторонние сайты открываются во внешних приложениях.
 */
public class MainActivity extends Activity {
    private static final String HOME = "https://taxirent.kz/";
    private static final int REQ_FILE = 1;

    private WebView web;
    private View splash, error;
    private TextView errorText;
    private ValueCallback<Uri[]> fileCallback;
    private boolean pageError, shown;
    private String failedUrl;
    private TextView diagView;                                   // только в debug-сборке: этапы выбора файла на экране (без имён файлов и персональных данных)
    private final java.util.ArrayDeque<String> diagLines = new java.util.ArrayDeque<>();
    private boolean debuggable() { return (getApplicationInfo().flags & android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0; }
    private void diag(String line) {
        if (diagView == null) return;
        diagLines.addLast(new java.text.SimpleDateFormat("HH:mm:ss", Locale.ROOT).format(new java.util.Date()) + " " + line);
        while (diagLines.size() > 12) diagLines.removeFirst();
        diagView.setText(android.text.TextUtils.join("\n", diagLines)); diagView.setVisibility(View.VISIBLE);
    }
    private void setupDiag() {
        if (!debuggable()) return;
        diagView = new TextView(this);
        diagView.setTextSize(10); diagView.setTextColor(0xFFFFFFFF); diagView.setBackgroundColor(0xCC000000); diagView.setPadding(12, 8, 12, 8); diagView.setVisibility(View.GONE);
        diagView.setOnClickListener(v -> v.setVisibility(View.GONE));   // тап — скрыть
        android.widget.FrameLayout.LayoutParams lp = new android.widget.FrameLayout.LayoutParams(android.view.ViewGroup.LayoutParams.MATCH_PARENT, android.view.ViewGroup.LayoutParams.WRAP_CONTENT, android.view.Gravity.BOTTOM);
        ((android.view.ViewGroup) findViewById(R.id.root)).addView(diagView, lp);
        diag("диагностика включена (тап по панели — скрыть)");
    }

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        setContentView(R.layout.activity_main);
        web = findViewById(R.id.web);
        splash = findViewById(R.id.splash);
        error = findViewById(R.id.error);
        errorText = findViewById(R.id.error_text);
        ((Button) findViewById(R.id.retry)).setOnClickListener(v -> retry());
        insets();
        setupDiag();
        backHandler();
        setupWebView();
        clearCacheOnUpdate();
        if (state != null && web.restoreState(state) != null) { if (!online()) showError(R.string.error_offline); }
        else load(HOME);
    }

    /** targetSdk 36: окно рисуется под системными панелями (edge-to-edge) — отступы под статус-бар, вырез, навигацию и клавиатуру задаём сами. */
    private void insets() {
        View root = findViewById(R.id.root);
        root.setOnApplyWindowInsetsListener((v, w) -> {
            int l, t, r, b;
            if (Build.VERSION.SDK_INT >= 30) {
                android.graphics.Insets i = w.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
                l = i.left; t = i.top; r = i.right; b = i.bottom;
            } else { l = w.getSystemWindowInsetLeft(); t = w.getSystemWindowInsetTop(); r = w.getSystemWindowInsetRight(); b = w.getSystemWindowInsetBottom(); }
            v.setPadding(l, t, r, b);
            return WindowInsets.CONSUMED;
        });
        root.requestApplyInsets();
    }

    /** targetSdk 36: onBackPressed() системой больше не вызывается (предиктивный «Назад») — регистрируем обработчик. */
    private OnBackInvokedCallback backCb;
    private void backHandler() {
        if (Build.VERSION.SDK_INT >= 33) {
            backCb = this::handleBack;
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_DEFAULT, backCb);
        }
    }
    private void handleBack() {
        if (error.getVisibility() == View.VISIBLE) { finish(); return; }
        if (web.canGoBack()) web.goBack(); else finish();
    }

    /** После обновления приложения сбрасываем HTTP-кэш WebView, чтобы не держать старые скрипты сайта (cookie и вход сохраняются). */
    private void clearCacheOnUpdate() {
        android.content.SharedPreferences sp = getSharedPreferences("app", MODE_PRIVATE);
        int code = 0;
        try { code = getPackageManager().getPackageInfo(getPackageName(), 0).versionCode; } catch (Exception e) { return; }
        if (sp.getInt("cache_for", 0) != code) { web.clearCache(true); sp.edit().putInt("cache_for", code).apply(); }
    }

    private void setupWebView() {
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        s.setSupportMultipleWindows(false);
        s.setSafeBrowsingEnabled(true);
        s.setTextZoom(100);
        s.setUserAgentString(s.getUserAgentString() + " TaxiRentApp/0.2.6" + (debuggable() ? " TaxiRentDiag" : ""));
        CookieManager cm = CookieManager.getInstance();
        cm.setAcceptCookie(true);                      // сессия сайта (cookie) хранится в WebView и переживает перезапуск приложения
        cm.setAcceptThirdPartyCookies(web, false);
        web.setWebViewClient(new Client());
        web.setWebChromeClient(new Chrome());
    }

    // ───── навигация ─────
    private static boolean ownHost(String h) { return "taxirent.kz".equals(h) || "www.taxirent.kz".equals(h); }

    private void load(String url) {
        pageError = false;
        if (!online()) { failedUrl = url; showError(R.string.error_offline); return; }
        if (!shown) { splash.setVisibility(View.VISIBLE); }
        error.setVisibility(View.GONE);
        web.loadUrl(url);
    }

    private void retry() {
        String u = failedUrl;
        failedUrl = null;
        Uri p = u == null ? null : Uri.parse(u);
        load(p != null && "https".equals(p.getScheme()) && ownHost(p.getHost()) ? u : HOME);
    }

    private boolean online() {
        ConnectivityManager cm = (ConnectivityManager) getSystemService(CONNECTIVITY_SERVICE);
        Network n = cm == null ? null : cm.getActiveNetwork();
        NetworkCapabilities c = n == null ? null : cm.getNetworkCapabilities(n);
        return c != null && c.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET);
    }

    private void showError(int msg) {
        pageError = true;
        errorText.setText(msg);
        splash.setVisibility(View.GONE);
        web.setVisibility(View.INVISIBLE);
        error.setVisibility(View.VISIBLE);
    }

    private void external(Intent i) {
        try { startActivity(i); } catch (ActivityNotFoundException | SecurityException e) { Toast.makeText(this, R.string.no_app, Toast.LENGTH_SHORT).show(); }
    }

    /** true — переход обработан здесь (WebView его не выполняет). */
    private boolean route(Uri u) {
        String scheme = u.getScheme() == null ? "" : u.getScheme().toLowerCase(Locale.ROOT);
        String host = u.getHost() == null ? "" : u.getHost().toLowerCase(Locale.ROOT);
        switch (scheme) {
            case "https":
                if (ownHost(host)) return false;                                                  // сайт TaxiRent — внутри приложения
                external(new Intent(Intent.ACTION_VIEW, u));                                      // wa.me, t.me и любые другие сайты — во внешнем приложении/браузере
                return true;
            case "http":
                if (ownHost(host)) { web.loadUrl(u.buildUpon().scheme("https").build().toString()); return true; }   // небезопасный адрес сайта — только по HTTPS
                return true;                                                                       // чужой HTTP не открываем
            case "tel": case "sms": case "mailto":
                external(new Intent("tel".equals(scheme) ? Intent.ACTION_DIAL : Intent.ACTION_VIEW, u));
                return true;
            case "whatsapp": case "tg": case "telegram":
                external(new Intent(Intent.ACTION_VIEW, u));
                return true;
            default:
                return true;                                                                       // javascript:, file:, content:, data:, intent: и т.п. блокируются
        }
    }

    private class Client extends WebViewClient {
        @Override public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest r) { return route(r.getUrl()); }
        @Override public void onPageStarted(WebView v, String url, Bitmap icon) { pageError = false; }
        @Override public void onPageFinished(WebView v, String url) {
            if (pageError) return;
            shown = true;
            error.setVisibility(View.GONE);
            splash.setVisibility(View.GONE);
            web.setVisibility(View.VISIBLE);
            CookieManager.getInstance().flush();
        }
        @Override public void onReceivedError(WebView v, WebResourceRequest r, WebResourceError e) {
            if (!r.isForMainFrame()) return;
            failedUrl = r.getUrl().toString();
            showError(online() ? R.string.error_generic : R.string.error_offline);
        }
        @Override public void onReceivedHttpError(WebView v, WebResourceRequest r, WebResourceResponse resp) {
            if (r.isForMainFrame() && resp.getStatusCode() >= 500) { failedUrl = r.getUrl().toString(); showError(R.string.error_generic); }
        }
        @Override public void onReceivedSslError(WebView v, SslErrorHandler h, SslError e) {
            h.cancel();                                                                            // сертификат не принимаем никогда
            failedUrl = e.getUrl();
            showError(R.string.error_ssl);
        }
    }

    // ───── выбор фото из галереи (системный выбор файлов, разрешения на хранилище не нужны) ─────
    private boolean multiPick, retriedPicker;
    private class Chrome extends WebChromeClient {
        @Override public boolean onShowFileChooser(WebView v, ValueCallback<Uri[]> cb, FileChooserParams p) {
            diag("диалог: mode=" + (p == null ? "?" : p.getMode()) + ", accept=" + (p == null || p.getAcceptTypes() == null ? "?" : android.text.TextUtils.join(",", p.getAcceptTypes())) + (fileCallback != null ? ", прежний callback сброшен" : ""));
            if (fileCallback != null) fileCallback.onReceiveValue(null);
            fileCallback = cb;
            multiPick = p != null && p.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE;
            retriedPicker = false;
            Intent i = new Intent(Intent.ACTION_GET_CONTENT).addCategory(Intent.CATEGORY_OPENABLE).setType("image/*");
            if (multiPick) i.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
            try { startActivityForResult(Intent.createChooser(i, getString(R.string.pick_photo)), REQ_FILE); }
            catch (ActivityNotFoundException e) { diag("диалог: нет приложения для выбора"); fileCallback = null; cb.onReceiveValue(null); Toast.makeText(MainActivity.this, R.string.no_app, Toast.LENGTH_SHORT).show(); }
            return true;
        }
    }

    /** Собирает URI из результата сами: и из ClipData (может быть непустым при data == null), и из getData(). Дубли отбрасываются. */
    static java.util.List<Uri> collectUris(Intent data, String ownPackage) {
        java.util.LinkedHashSet<Uri> out = new java.util.LinkedHashSet<>();
        if (data == null) return new java.util.ArrayList<>();
        android.content.ClipData cd = data.getClipData();
        if (cd != null) for (int k = 0; k < cd.getItemCount(); k++) { Uri u = cd.getItemAt(k).getUri(); if (u != null) out.add(u); }
        Uri one = data.getData();
        if (one != null) out.add(one);
        return safeUris(out, ownPackage);
    }

    /** Только content:// и не больше MAX_FILES штук: file://, http(s)://, intent:// и прочее от стороннего «выбора файла» WebView не получает
     *  (иначе приложение могло бы отдать странице свои закрытые файлы). ClipData при этом разбирается как раньше. */
    static final int MAX_FILES = 10;
    static java.util.List<Uri> safeUris(java.util.Collection<Uri> in, String ownPackage) {
        java.util.ArrayList<Uri> r = new java.util.ArrayList<>();
        for (Uri u : in) {
            if (u == null || !"content".equals(u.getScheme())) continue;
            String a = u.getAuthority();
            if (a == null || a.isEmpty() || (ownPackage != null && a.startsWith(ownPackage))) continue;     // провайдеры самого приложения (его закрытые файлы) не отдаём
            r.add(u);
            if (r.size() >= MAX_FILES) break;
        }
        return r;
    }

    @Override
    protected void onActivityResult(int req, int res, Intent data) {
        if (req != REQ_FILE) { super.onActivityResult(req, res, data); return; }
        android.content.ClipData cd = data == null ? null : data.getClipData();
        diag("результат: code=" + res + ", data=" + (data == null ? "null" : (data.getData() != null ? "uri" : "нет uri")) + ", clip=" + (cd == null ? "null" : cd.getItemCount()) + (data != null && data.getExtras() != null ? ", extras=" + data.getExtras().size() : ""));
        java.util.List<Uri> found = res == RESULT_OK ? collectUris(data, getPackageName()) : new java.util.ArrayList<>();
        if (res == RESULT_OK && found.isEmpty()) {                       // запасной путь: штатный разбор WebView
            Uri[] pr = WebChromeClient.FileChooserParams.parseResult(res, data);
            if (pr != null) found = safeUris(java.util.Arrays.asList(pr), getPackageName());
            diag("разбор своим кодом: 0, parseResult: " + (pr == null ? "null" : pr.length));
        }
        if (res == RESULT_OK && found.isEmpty() && !retriedPicker && Build.VERSION.SDK_INT >= 33 && fileCallback != null) {   // выбор «успешен», но фото нет — один раз пробуем системный Photo Picker
            retriedPicker = true;
            Intent pick = new Intent("android.provider.action.PICK_IMAGES");
            if (multiPick) pick.putExtra("android.provider.extra.PICK_IMAGES_MAX", 10);
            try { diag("повтор через Photo Picker"); startActivityForResult(pick, REQ_FILE); return; } catch (Exception e) { diag("Photo Picker недоступен: " + e.getClass().getSimpleName()); }
        }
        Uri[] uris = found.isEmpty() ? null : found.toArray(new Uri[0]);
        diag("итог: к WebView передаётся " + (uris == null ? "null" : uris.length + " шт.") + " (clip=" + (cd == null ? 0 : cd.getItemCount()) + ")");
        if (uris != null && debuggable()) for (int i = 0; i < uris.length && i < 5; i++) probe(uris[i], i);
        if (fileCallback != null) {
            fileCallback.onReceiveValue(uris);
            fileCallback = null;
            diag("callback передан в WebView");
        }
    }

    /** debug: схема, тип, размер и пробное чтение (4 байта, только сигнатура) выбранного URI — имён и содержимого не показываем. */
    private void probe(Uri u, int i) {
        try {
            String type = getContentResolver().getType(u); long size = -1;
            try (android.database.Cursor c = getContentResolver().query(u, new String[]{android.provider.OpenableColumns.SIZE}, null, null, null)) { if (c != null && c.moveToFirst() && !c.isNull(0)) size = c.getLong(0); }
            String magic = "-"; long read = 0;
            try (java.io.InputStream in = getContentResolver().openInputStream(u)) { if (in != null) { byte[] b = new byte[4]; int n = in.read(b); read = n; StringBuilder sb = new StringBuilder(); for (int k = 0; k < Math.max(n, 0); k++) sb.append(String.format(Locale.ROOT, "%02x", b[k])); magic = sb.toString(); } }
            diag("#" + i + ": " + u.getScheme() + ", " + type + ", " + size + " Б, чтение=" + read + " (" + magic + ")");
        } catch (Exception e) { diag("#" + i + ": ОШИБКА чтения " + e.getClass().getSimpleName()); }
    }

    // ───── системные события ─────
    @Override
    public void onBackPressed() {                                              // Android 8–12 (на 13+ работает backHandler)
        if (Build.VERSION.SDK_INT >= 33) { super.onBackPressed(); return; }
        handleBack();
    }

    @Override protected void onSaveInstanceState(Bundle out) { super.onSaveInstanceState(out); web.saveState(out); }
    @Override protected void onPause() { super.onPause(); CookieManager.getInstance().flush(); web.onPause(); }
    @Override protected void onResume() { super.onResume(); web.onResume(); }
    @Override protected void onDestroy() { if (Build.VERSION.SDK_INT >= 33 && backCb != null) getOnBackInvokedDispatcher().unregisterOnBackInvokedCallback(backCb); if (fileCallback != null) fileCallback.onReceiveValue(null); web.destroy(); super.onDestroy(); }
}
