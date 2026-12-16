package com.krug.chat;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.DownloadManager;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.net.http.SslError;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.provider.MediaStore;
import android.text.InputType;
import android.text.TextUtils;
import android.util.Base64;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.DownloadListener;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.SslErrorHandler;
import android.webkit.URLUtil;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import androidx.activity.OnBackPressedCallback;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.annotation.Nullable;
import androidx.appcompat.app.AlertDialog;
import androidx.appcompat.app.AppCompatActivity;
import androidx.core.content.ContextCompat;
import androidx.core.content.FileProvider;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import androidx.swiperefreshlayout.widget.SwipeRefreshLayout;

import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStream;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.HashSet;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;

public class MainActivity extends AppCompatActivity {
    private static final String PREFS_NAME = "krug_prefs";
    private static final String KEY_SERVER_URL = "server_url";
    private static final String KEY_MIRROR_URLS = "mirror_urls";

    private SwipeRefreshLayout swipeRefreshLayout;
    private WebView webView;
    @Nullable
    private ValueCallback<Uri[]> pendingFileCallback;
    @Nullable
    private WebChromeClient.FileChooserParams pendingChooserParams;
    @Nullable
    private Uri pendingCameraUri;
    @Nullable
    private PermissionRequest pendingWebPermissionRequest;
    @Nullable
    private String[] pendingWebPermissionResources;

    private volatile boolean innerScrollAtTop = true;
    private volatile String authToken = "";
    private String activeServerUrl = "";
    private final Set<String> failedMirrorsInCycle = new HashSet<>();

    private final ActivityResultLauncher<Intent> filePickerLauncher =
            registerForActivityResult(new ActivityResultContracts.StartActivityForResult(), result -> {
                if (pendingFileCallback == null) {
                    pendingCameraUri = null;
                    return;
                }
                Uri[] uris = null;
                if (result.getResultCode() == Activity.RESULT_OK) {
                    Intent data = result.getData();
                    if (data != null) {
                        uris = WebChromeClient.FileChooserParams.parseResult(result.getResultCode(), data);
                    }
                    if ((uris == null || uris.length == 0) && pendingCameraUri != null) {
                        uris = new Uri[]{pendingCameraUri};
                    }
                }
                pendingFileCallback.onReceiveValue(uris);
                pendingFileCallback = null;
                pendingCameraUri = null;
            });

    private final ActivityResultLauncher<String> cameraPermissionLauncher =
            registerForActivityResult(new ActivityResultContracts.RequestPermission(), granted -> {
                if (pendingFileCallback == null || pendingChooserParams == null) {
                    return;
                }
                WebChromeClient.FileChooserParams params = pendingChooserParams;
                pendingChooserParams = null;
                launchFileAndCameraChooser(params, Boolean.TRUE.equals(granted));
            });

    private final ActivityResultLauncher<String[]> webPermissionLauncher =
            registerForActivityResult(new ActivityResultContracts.RequestMultiplePermissions(), result -> {
                PermissionRequest req = pendingWebPermissionRequest;
                String[] resources = pendingWebPermissionResources;
                pendingWebPermissionRequest = null;
                pendingWebPermissionResources = null;
                if (req == null) {
                    return;
                }
                boolean granted = true;
                if (resources != null) {
                    for (String res : resources) {
                        if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(res)
                                && !Boolean.TRUE.equals(result.get(Manifest.permission.RECORD_AUDIO))
                                && ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO)
                                        != PackageManager.PERMISSION_GRANTED) {
                            granted = false;
                        }
                        if (PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(res)
                                && !Boolean.TRUE.equals(result.get(Manifest.permission.CAMERA))
                                && ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA)
                                        != PackageManager.PERMISSION_GRANTED) {
                            granted = false;
                        }
                    }
                }
                if (granted && resources != null && resources.length > 0) {
                    req.grant(resources);
                } else {
                    req.deny();
                }
            });

    @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
    @Override
    protected void onCreate(@Nullable Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        swipeRefreshLayout = new SwipeRefreshLayout(this);
        swipeRefreshLayout.setColorSchemeColors(0xFF2563EB);
        webView = new WebView(this);
        swipeRefreshLayout.addView(webView, new ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
        ));
        setContentView(swipeRefreshLayout);

        swipeRefreshLayout.setOnRefreshListener(() -> {
            if (webView != null) {
                String currentUrl = webView.getUrl();
                if (currentUrl == null || currentUrl.startsWith("about:") || currentUrl.startsWith("data:")) {
                    loadPrimaryOrReset();
                } else {
                    webView.reload();
                }
            }
        });
        swipeRefreshLayout.setOnChildScrollUpCallback((parent, child) ->
                !innerScrollAtTop || webView.getScrollY() > 0
        );

        CookieManager cookieManager = CookieManager.getInstance();
        cookieManager.setAcceptCookie(true);
        cookieManager.setAcceptThirdPartyCookies(webView, true);

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setCacheMode(WebSettings.LOAD_DEFAULT);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(true);
        settings.setSupportMultipleWindows(false);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setUserAgentString(settings.getUserAgentString() + " KrugAndroid/" + BuildConfig.VERSION_NAME);

        webView.addJavascriptInterface(new KrugAndroidBridge(), "KrugAndroid");

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (uri == null || uri.getScheme() == null) {
                    return false;
                }
                String scheme = uri.getScheme().toLowerCase(Locale.ROOT);
                if ("http".equals(scheme) || "https".equals(scheme)) {
                    return false;
                }
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, uri));
                } catch (Exception ignored) {
                }
                return true;
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                super.onPageFinished(view, url);
                swipeRefreshLayout.setRefreshing(false);
                CookieManager.getInstance().flush();
                if (url != null && (url.startsWith("http://") || url.startsWith("https://"))) {
                    failedMirrorsInCycle.clear();
                    installScrollMonitor();
                } else {
                    innerScrollAtTop = true;
                }
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request != null && request.isForMainFrame()) {
                    swipeRefreshLayout.setRefreshing(false);
                    String failedUrl = activeServerUrl.isEmpty() ? getConfiguredServerUrl() : activeServerUrl;
                    failedMirrorsInCycle.add(failedUrl);
                    String nextMirror = findNextUntriedMirror();
                    if (nextMirror != null) {
                        activeServerUrl = nextMirror;
                        Toast.makeText(
                                MainActivity.this,
                                "Переключение на зеркало: " + nextMirror,
                                Toast.LENGTH_SHORT
                        ).show();
                        view.loadUrl(nextMirror);
                        return;
                    }
                    showConnectionErrorPage(failedUrl);
                }
            }

            @Override
            public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
                swipeRefreshLayout.setRefreshing(false);
                String url = error != null && error.getUrl() != null ? error.getUrl() : activeServerUrl;
                String reason = describeSslError(error);
                new AlertDialog.Builder(MainActivity.this)
                        .setTitle("Проверка SSL-сертификата")
                        .setMessage("Не удалось автоматически проверить сертификат для "
                                + url + ".\nПричина: " + reason
                                + "\n\nПродолжайте только если вы доверяете этому серверу или корпоративному прокси.")
                        .setPositiveButton("Довериться и продолжить", (d, w) -> handler.proceed())
                        .setNegativeButton("Отменить", (d, w) -> handler.cancel())
                        .setOnCancelListener(d -> handler.cancel())
                        .show();
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView webView,
                                             ValueCallback<Uri[]> filePathCallback,
                                             FileChooserParams fileChooserParams) {
                if (pendingFileCallback != null) {
                    pendingFileCallback.onReceiveValue(null);
                    pendingFileCallback = null;
                }
                pendingFileCallback = filePathCallback;
                pendingCameraUri = null;
                boolean wantsCamera = shouldOfferCamera(fileChooserParams);
                if (wantsCamera && ContextCompat.checkSelfPermission(
                        MainActivity.this,
                        Manifest.permission.CAMERA
                ) != PackageManager.PERMISSION_GRANTED) {
                    pendingChooserParams = fileChooserParams;
                    cameraPermissionLauncher.launch(Manifest.permission.CAMERA);
                    return true;
                }
                return launchFileAndCameraChooser(fileChooserParams, wantsCamera);
            }

            @Override
            public void onPermissionRequest(PermissionRequest request) {
                if (request == null) {
                    return;
                }
                runOnUiThread(() -> handleWebPermissionRequest(request));
            }
        });

        webView.setDownloadListener(new DownloadListener() {
            @Override
            public void onDownloadStart(String url, String userAgent, String contentDisposition, String mimeType, long contentLength) {
                if (url == null || url.startsWith("blob:") || url.startsWith("data:")) {
                    return;
                }
                try {
                    Uri downloadUri = Uri.parse(url);
                    DownloadManager.Request req = new DownloadManager.Request(downloadUri);
                    req.setMimeType(mimeType);
                    String cookies = CookieManager.getInstance().getCookie(url);
                    if (cookies != null) {
                        req.addRequestHeader("Cookie", cookies);
                    }
                    if (!TextUtils.isEmpty(authToken) && isSameHostAsActiveServer(downloadUri)) {
                        req.addRequestHeader("Authorization", "Bearer " + authToken);
                    }
                    req.addRequestHeader("User-Agent", userAgent);
                    String fileName = URLUtil.guessFileName(url, contentDisposition, mimeType);
                    req.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
                    req.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, fileName);
                    DownloadManager dm = (DownloadManager) getSystemService(Context.DOWNLOAD_SERVICE);
                    if (dm != null) {
                        dm.enqueue(req);
                        Toast.makeText(MainActivity.this, "Загрузка: " + fileName, Toast.LENGTH_SHORT).show();
                    }
                } catch (Exception e) {
                    Toast.makeText(MainActivity.this, "Не удалось скачать файл", Toast.LENGTH_SHORT).show();
                }
            }
        });

        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                webView.evaluateJavascript(
                        "(function(){"
                                + "var m=document.getElementById('modalBackdrop');"
                                + "if(m&&m.style.display==='flex'){document.getElementById('modalCloseBtn')?.click();return 'handled';}"
                                + "var a=document.getElementById('app');"
                                + "if(a&&a.classList.contains('chat-open')){document.getElementById('mobileBackBtn')?.click();return 'handled';}"
                                + "return 'pass';"
                                + "})();",
                        value -> {
                            if ("\"handled\"".equals(value)) {
                                return;
                            }
                            if (webView.canGoBack()) {
                                webView.goBack();
                            } else {
                                setEnabled(false);
                                getOnBackPressedDispatcher().onBackPressed();
                            }
                        }
                );
            }
        });

        loadPrimaryOrReset();
    }

    private void installScrollMonitor() {
        String js = "(function(){"
                + "if(window.__krugScrollHooked)return;"
                + "window.__krugScrollHooked=true;"
                + "function checkTop(){"
                + "  var ids=['messages','chatlist','modalCard'];"
                + "  for(var i=0;i<ids.length;i++){"
                + "    var el=document.getElementById(ids[i]);"
                + "    if(el&&el.scrollTop>4){KrugAndroid.setInnerScrollTop(false);return;}"
                + "  }"
                + "  var root=document.scrollingElement;"
                + "  KrugAndroid.setInnerScrollTop(!root||root.scrollTop<=4);"
                + "}"
                + "document.addEventListener('scroll',checkTop,true);"
                + "document.addEventListener('touchstart',checkTop,{passive:true,capture:true});"
                + "checkTop();"
                + "})();";
        webView.evaluateJavascript(js, null);
    }

    private boolean shouldOfferCamera(@Nullable WebChromeClient.FileChooserParams params) {
        if (params == null) {
            return true;
        }
        String[] types = params.getAcceptTypes();
        if (types == null || types.length == 0) {
            return true;
        }
        for (String t : types) {
            if (t == null || t.trim().isEmpty() || "*/*".equals(t.trim()) || t.trim().startsWith("image/")) {
                return true;
            }
        }
        return false;
    }

    private boolean launchFileAndCameraChooser(WebChromeClient.FileChooserParams params, boolean includeCamera) {
        try {
            Intent contentIntent = params.createIntent();
            List<Intent> extraIntents = new ArrayList<>();
            if (includeCamera && getPackageManager().hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY)) {
                Intent camIntent = createCameraIntent();
                if (camIntent != null) {
                    extraIntents.add(camIntent);
                }
            }
            if (extraIntents.isEmpty()) {
                filePickerLauncher.launch(contentIntent);
                return true;
            }
            Intent chooser = Intent.createChooser(contentIntent, "Выберите файл или фото");
            chooser.putExtra(Intent.EXTRA_INITIAL_INTENTS, extraIntents.toArray(new Intent[0]));
            filePickerLauncher.launch(chooser);
            return true;
        } catch (Exception e) {
            if (pendingFileCallback != null) {
                pendingFileCallback.onReceiveValue(null);
                pendingFileCallback = null;
            }
            pendingCameraUri = null;
            return false;
        }
    }

    @Nullable
    private Intent createCameraIntent() {
        try {
            File camDir = new File(getCacheDir(), "camera");
            if (!camDir.exists() && !camDir.mkdirs()) {
                return null;
            }
            String stamp = new SimpleDateFormat("yyyyMMdd_HHmmss", Locale.US).format(new Date());
            File photoFile = File.createTempFile("krug_" + stamp + "_", ".jpg", camDir);
            Uri uri = FileProvider.getUriForFile(this, getPackageName() + ".fileprovider", photoFile);
            Intent camIntent = new Intent(MediaStore.ACTION_IMAGE_CAPTURE);
            camIntent.putExtra(MediaStore.EXTRA_OUTPUT, uri);
            camIntent.addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION | Intent.FLAG_GRANT_READ_URI_PERMISSION);
            if (camIntent.resolveActivity(getPackageManager()) != null) {
                pendingCameraUri = uri;
                return camIntent;
            }
        } catch (Exception ignored) {
        }
        return null;
    }

    private void handleWebPermissionRequest(PermissionRequest request) {
        if (!isTrustedServerOrigin(request.getOrigin())) {
            request.deny();
            return;
        }
        String[] requested = request.getResources();
        if (requested == null || requested.length == 0) {
            request.deny();
            return;
        }
        List<String> allowed = new ArrayList<>();
        List<String> missingPermissions = new ArrayList<>();
        for (String res : requested) {
            if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(res)) {
                allowed.add(res);
                if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO)
                        != PackageManager.PERMISSION_GRANTED) {
                    missingPermissions.add(Manifest.permission.RECORD_AUDIO);
                }
            } else if (PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(res)) {
                allowed.add(res);
                if (ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA)
                        != PackageManager.PERMISSION_GRANTED) {
                    missingPermissions.add(Manifest.permission.CAMERA);
                }
            }
        }
        if (allowed.isEmpty()) {
            request.deny();
            return;
        }
        String[] allowedArr = allowed.toArray(new String[0]);
        if (missingPermissions.isEmpty()) {
            request.grant(allowedArr);
            return;
        }
        if (pendingWebPermissionRequest != null) {
            pendingWebPermissionRequest.deny();
        }
        pendingWebPermissionRequest = request;
        pendingWebPermissionResources = allowedArr;
        webPermissionLauncher.launch(missingPermissions.toArray(new String[0]));
    }

    private boolean isTrustedServerOrigin(@Nullable Uri originUri) {
        if (originUri == null || originUri.getHost() == null) {
            return false;
        }
        String host = originUri.getHost();
        for (String candidate : getAllServerUrls()) {
            try {
                Uri serverUri = Uri.parse(candidate);
                if (serverUri.getHost() != null && host.equalsIgnoreCase(serverUri.getHost())) {
                    return true;
                }
            } catch (Exception ignored) {
            }
        }
        return isSameHostAsActiveServer(originUri);
    }

    private boolean isSameHostAsActiveServer(Uri downloadUri) {
        if (downloadUri == null || downloadUri.getHost() == null) {
            return false;
        }
        String active = activeServerUrl.isEmpty() ? getConfiguredServerUrl() : activeServerUrl;
        try {
            Uri serverUri = Uri.parse(active);
            return serverUri.getHost() != null
                    && downloadUri.getHost().equalsIgnoreCase(serverUri.getHost());
        } catch (Exception ignored) {
            return false;
        }
    }

    private String describeSslError(@Nullable SslError error) {
        if (error == null) {
            return "Неизвестная ошибка сертификата";
        }
        switch (error.getPrimaryError()) {
            case SslError.SSL_UNTRUSTED:
                return "Недоверенный центр сертификации (или самоподписанный сертификат)";
            case SslError.SSL_EXPIRED:
                return "Срок действия сертификата истек";
            case SslError.SSL_IDMISMATCH:
                return "Имя домена не совпадает с сертификатом";
            case SslError.SSL_NOTYETVALID:
                return "Срок действия сертификата еще не наступил";
            default:
                return "Ошибка проверки TLS";
        }
    }

    private String getConfiguredServerUrl() {
        SharedPreferences prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
        String saved = prefs.getString(KEY_SERVER_URL, "");
        if (saved != null && !saved.trim().isEmpty()) {
            return saved.trim();
        }
        return BuildConfig.KRUG_SERVER_URL;
    }

    private String getConfiguredMirrorsRaw() {
        SharedPreferences prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
        if (prefs.contains(KEY_MIRROR_URLS)) {
            return prefs.getString(KEY_MIRROR_URLS, "");
        }
        return BuildConfig.KRUG_FALLBACK_URLS;
    }

    private List<String> getAllServerUrls() {
        LinkedHashSet<String> urls = new LinkedHashSet<>();
        String primary = normalizeServerUrl(getConfiguredServerUrl());
        if (primary != null) {
            urls.add(primary);
        }
        String rawMirrors = getConfiguredMirrorsRaw();
        if (rawMirrors != null && !rawMirrors.trim().isEmpty()) {
            String[] tokens = rawMirrors.split("[,;\\r\\n]+");
            for (String token : tokens) {
                String clean = normalizeServerUrl(token);
                if (clean != null) {
                    urls.add(clean);
                }
            }
        }
        return new ArrayList<>(urls);
    }

    @Nullable
    private String normalizeServerUrl(@Nullable String raw) {
        if (raw == null) {
            return null;
        }
        String trimmed = raw.trim();
        if (trimmed.isEmpty()) {
            return null;
        }
        if (!trimmed.startsWith("http://") && !trimmed.startsWith("https://")) {
            return null;
        }
        return trimmed.endsWith("/") && trimmed.length() > 8
                ? trimmed.substring(0, trimmed.length() - 1)
                : trimmed;
    }

    @Nullable
    private String findNextUntriedMirror() {
        for (String candidate : getAllServerUrls()) {
            if (!failedMirrorsInCycle.contains(candidate)) {
                return candidate;
            }
        }
        return null;
    }

    private void loadPrimaryOrReset() {
        failedMirrorsInCycle.clear();
        activeServerUrl = getConfiguredServerUrl();
        webView.loadUrl(activeServerUrl);
    }

    private void showMirrorPickerDialog() {
        List<String> urls = getAllServerUrls();
        if (urls.isEmpty()) {
            showServerUrlDialog();
            return;
        }
        String[] items = urls.toArray(new String[0]);
        new AlertDialog.Builder(this)
                .setTitle("Выбор зеркала сервера")
                .setItems(items, (d, idx) -> {
                    failedMirrorsInCycle.clear();
                    activeServerUrl = items[idx];
                    webView.loadUrl(activeServerUrl);
                })
                .setNeutralButton("Настроить списки", (d, w) -> showServerUrlDialog())
                .setNegativeButton("Отмена", null)
                .show();
    }

    private void showConnectionErrorPage(String targetUrl) {
        String safeUrl = TextUtils.htmlEncode(targetUrl);
        int mirrorCount = getAllServerUrls().size();
        String mirrorBtn = mirrorCount > 1
                ? "<button class='secondary' onclick='KrugAndroid.openMirrorPicker()'>Выбрать зеркало (" + mirrorCount + ")</button>"
                : "";
        String html = "<!DOCTYPE html><html lang='ru'><head><meta charset='utf-8'>"
                + "<meta name='viewport' content='width=device-width,initial-scale=1'>"
                + "<style>"
                + "body{margin:0;font-family:system-ui,sans-serif;background:#0b172d;color:#eef2ff;"
                + "display:flex;align-items:center;justify-content:center;min-height:100vh;padding:24px;box-sizing:border-box}"
                + ".card{background:#152442;border:1px solid #263d6b;border-radius:14px;padding:20px;max-width:380px;width:100%}"
                + "h2{margin:0 0 8px;font-size:20px}"
                + "p{margin:0 0 14px;color:#b8c7e8;font-size:14px;word-break:break-all}"
                + ".row{display:flex;gap:10px;flex-wrap:wrap}"
                + "button{flex:1;min-width:130px;padding:12px 14px;border:none;border-radius:8px;font:inherit;font-weight:600;cursor:pointer}"
                + ".primary{background:#4a6cf7;color:#fff}"
                + ".secondary{background:#23375f;color:#eef2ff}"
                + "</style></head><body><div class='card'>"
                + "<h2>Нет связи с сервером</h2>"
                + "<p>Проверенный адрес: " + safeUrl + "</p>"
                + "<div class='row'>"
                + "<button class='primary' onclick='KrugAndroid.retryLoad()'>Повторить</button>"
                + mirrorBtn
                + "<button class='secondary' onclick='KrugAndroid.openServerSettings()'>Адреса серверов</button>"
                + "</div></div></body></html>";
        webView.loadDataWithBaseURL(null, html, "text/html", "UTF-8", null);
    }

    private void showServerUrlDialog() {
        LinearLayout container = new LinearLayout(this);
        container.setOrientation(LinearLayout.VERTICAL);
        int pad = Math.round(16 * getResources().getDisplayMetrics().density);
        container.setPadding(pad, pad / 2, pad, 0);

        TextView mainLbl = new TextView(this);
        mainLbl.setText("Основной URL сервера (http:// или https://):");
        EditText primaryInput = new EditText(this);
        primaryInput.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        primaryInput.setText(getConfiguredServerUrl());
        primaryInput.setSelection(primaryInput.getText().length());

        TextView mirrorsLbl = new TextView(this);
        mirrorsLbl.setText("Резервные CDN-зеркала (по одному в строке):");
        mirrorsLbl.setPadding(0, pad / 2, 0, 0);
        EditText mirrorsInput = new EditText(this);
        mirrorsInput.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_MULTI_LINE);
        mirrorsInput.setMinLines(2);
        mirrorsInput.setMaxLines(4);
        mirrorsInput.setHint("https://mirror1.example.com\nhttps://mirror2.example.com");
        String existingMirrors = getConfiguredMirrorsRaw();
        if (existingMirrors != null) {
            mirrorsInput.setText(existingMirrors.replace(",", "\n").trim());
        }

        container.addView(mainLbl);
        container.addView(primaryInput);
        container.addView(mirrorsLbl);
        container.addView(mirrorsInput);

        new AlertDialog.Builder(this)
                .setTitle("Сервер и зеркала «Круг»")
                .setView(container)
                .setPositiveButton("Сохранить", (dialog, which) -> {
                    String next = normalizeServerUrl(primaryInput.getText().toString());
                    if (next == null) {
                        Toast.makeText(this, "Адрес должен начинаться с http:// или https://", Toast.LENGTH_LONG).show();
                        return;
                    }
                    getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
                            .edit()
                            .putString(KEY_SERVER_URL, next)
                            .putString(KEY_MIRROR_URLS, mirrorsInput.getText().toString().trim())
                            .apply();
                    loadPrimaryOrReset();
                })
                .setNeutralButton("Сбросить", (dialog, which) -> {
                    getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
                            .edit()
                            .remove(KEY_SERVER_URL)
                            .remove(KEY_MIRROR_URLS)
                            .apply();
                    loadPrimaryOrReset();
                })
                .setNegativeButton("Отмена", null)
                .show();
    }

    private void applyThemeToSystemBars(String theme) {
        boolean isDark = "dark".equalsIgnoreCase(theme);
        WindowInsetsControllerCompat controller =
                WindowCompat.getInsetsController(getWindow(), getWindow().getDecorView());
        if (controller != null) {
            controller.setAppearanceLightStatusBars(!isDark);
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP && Build.VERSION.SDK_INT < 35) {
            getWindow().setStatusBarColor(isDark ? 0xFF111827 : 0xFFFFFFFF);
        }
    }

    private String sanitizeFileName(String raw) {
        if (raw == null || raw.trim().isEmpty()) {
            return "krug_file";
        }
        String cleaned = raw.replaceAll("[\\\\/:*?\"<>|]+", "_").trim();
        return cleaned.isEmpty() ? "krug_file" : cleaned;
    }

    public class KrugAndroidBridge {
        @JavascriptInterface
        public String getServerUrl() {
            return activeServerUrl.isEmpty() ? getConfiguredServerUrl() : activeServerUrl;
        }

        @JavascriptInterface
        public String getMirrorUrls() {
            return TextUtils.join("\n", getAllServerUrls());
        }

        @JavascriptInterface
        public void retryLoad() {
            runOnUiThread(MainActivity.this::loadPrimaryOrReset);
        }

        @JavascriptInterface
        public void openServerSettings() {
            runOnUiThread(MainActivity.this::showServerUrlDialog);
        }

        @JavascriptInterface
        public void openMirrorPicker() {
            runOnUiThread(MainActivity.this::showMirrorPickerDialog);
        }

        @JavascriptInterface
        public void syncAuthToken(String token) {
            authToken = token == null ? "" : token.trim();
        }

        @JavascriptInterface
        public void setThemeMode(String theme) {
            runOnUiThread(() -> applyThemeToSystemBars(theme));
        }

        @JavascriptInterface
        public void setInnerScrollTop(boolean atTop) {
            innerScrollAtTop = atTop;
        }

        @JavascriptInterface
        public void saveBase64File(String filename, String mimeType, String base64Data) {
            String safeName = sanitizeFileName(filename);
            String safeMime = (mimeType == null || mimeType.trim().isEmpty())
                    ? "application/octet-stream"
                    : mimeType.trim();
            try {
                byte[] bytes = Base64.decode(base64Data, Base64.DEFAULT);
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    ContentValues values = new ContentValues();
                    values.put(MediaStore.Downloads.DISPLAY_NAME, safeName);
                    values.put(MediaStore.Downloads.MIME_TYPE, safeMime);
                    values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
                    ContentResolver resolver = getContentResolver();
                    Uri uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                    if (uri != null) {
                        try (OutputStream out = resolver.openOutputStream(uri)) {
                            if (out != null) {
                                out.write(bytes);
                            }
                        }
                    }
                } else {
                    File downloadsDir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS);
                    if (!downloadsDir.exists()) {
                        downloadsDir.mkdirs();
                    }
                    File target = new File(downloadsDir, safeName);
                    try (FileOutputStream fos = new FileOutputStream(target)) {
                        fos.write(bytes);
                    }
                }
                runOnUiThread(() ->
                        Toast.makeText(MainActivity.this, "Сохранено в Загрузки: " + safeName, Toast.LENGTH_SHORT).show()
                );
            } catch (Exception e) {
                runOnUiThread(() ->
                        Toast.makeText(MainActivity.this, "Ошибка сохранения файла", Toast.LENGTH_SHORT).show()
                );
            }
        }
    }
}
