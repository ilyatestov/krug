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
import android.content.res.Configuration;
import android.graphics.Bitmap;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.Uri;
import android.net.http.SslError;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.provider.MediaStore;
import android.text.InputType;
import android.text.TextUtils;
import android.util.Base64;
import android.util.Base64InputStream;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.webkit.CookieManager;
import android.webkit.DownloadListener;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.SslErrorHandler;
import android.webkit.URLUtil;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import androidx.activity.OnBackPressedCallback;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.appcompat.app.AlertDialog;
import androidx.appcompat.app.AppCompatActivity;
import androidx.core.content.ContextCompat;
import androidx.core.content.FileProvider;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import androidx.swiperefreshlayout.widget.SwipeRefreshLayout;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.HashSet;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public class MainActivity extends AppCompatActivity {
    private static final String PREFS_NAME = "krug_prefs";
    private static final String KEY_SERVER_URL = "server_url";
    private static final String KEY_MIRROR_URLS = "mirror_urls";
    private static final String KEY_NOTIF_PERM_REQUESTED = "notif_perm_requested";
    private static final String STATE_ACTIVE_SERVER_URL = "state_active_server_url";
    private static final String STATE_TRUSTED_WEB_URL = "state_trusted_web_url";
    private static final long MAX_BASE64_SAVE_BYTES = 32L * 1024L * 1024L;
    private static final int MAX_SANITIZED_FILENAME_LEN = 180;

    private final ExecutorService fileIoExecutor = Executors.newSingleThreadExecutor();
    private final BiometricLockHelper biometricLockHelper = new BiometricLockHelper();
    private FrameLayout rootContainer;
    private SwipeRefreshLayout swipeRefreshLayout;
    private WebView webView;
    @Nullable
    private ValueCallback<Uri[]> pendingFileCallback;
    @Nullable
    private WebChromeClient.FileChooserParams pendingChooserParams;
    @Nullable
    private Uri pendingCameraUri;
    @Nullable
    private File pendingCameraFile;
    @Nullable
    private PermissionRequest pendingWebPermissionRequest;
    @Nullable
    private String[] pendingWebPermissionResources;
    @Nullable
    private String pendingSaveFilename;
    @Nullable
    private String pendingSaveMimeType;
    @Nullable
    private String pendingSaveBase64;

    private volatile boolean innerScrollAtTop = true;
    private volatile String authToken = "";
    private volatile String currentTrustedWebUrl = "";
    private volatile boolean showingInternalErrorPage = false;
    private volatile String activeServerUrl = "";
    private boolean networkCallbackRegistered = false;
    @Nullable
    private ConnectivityManager.NetworkCallback networkCallback;
    private final Set<String> failedMirrorsInCycle = new HashSet<>();

    private final ActivityResultLauncher<Intent> filePickerLauncher =
            registerForActivityResult(new ActivityResultContracts.StartActivityForResult(), result -> {
                File camFile = pendingCameraFile;
                Uri camUri = pendingCameraUri;
                pendingCameraFile = null;
                pendingCameraUri = null;
                if (pendingFileCallback == null) {
                    deleteFileQuietly(camFile);
                    return;
                }
                Uri[] uris = null;
                boolean usedCameraUri = false;
                if (result.getResultCode() == Activity.RESULT_OK) {
                    Intent data = result.getData();
                    if (data != null) {
                        uris = parseFileChooserResult(result.getResultCode(), data);
                    }
                    if ((uris == null || uris.length == 0)
                            && camUri != null
                            && camFile != null
                            && camFile.exists()
                            && camFile.length() > 0L) {
                        uris = new Uri[]{camUri};
                        usedCameraUri = true;
                    }
                }
                if (!usedCameraUri && camFile != null) {
                    deleteFileQuietly(camFile);
                }
                pendingFileCallback.onReceiveValue(uris);
                pendingFileCallback = null;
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
                List<String> grantedResources = new ArrayList<>();
                if (resources != null) {
                    for (String res : resources) {
                        if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(res)
                                && (Boolean.TRUE.equals(result.get(Manifest.permission.RECORD_AUDIO))
                                        || ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO)
                                                == PackageManager.PERMISSION_GRANTED)) {
                            grantedResources.add(res);
                        } else if (PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(res)
                                && (Boolean.TRUE.equals(result.get(Manifest.permission.CAMERA))
                                        || ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA)
                                                == PackageManager.PERMISSION_GRANTED)) {
                            grantedResources.add(res);
                        }
                    }
                }
                if (!grantedResources.isEmpty()) {
                    req.grant(grantedResources.toArray(new String[0]));
                } else {
                    req.deny();
                }
            });

    private final ActivityResultLauncher<String> notificationPermissionLauncher =
            registerForActivityResult(new ActivityResultContracts.RequestPermission(), granted -> {
                // Notification permission result is checked dynamically in KrugFcmHelper.
            });

    private final ActivityResultLauncher<String> storagePermissionLauncher =
            registerForActivityResult(new ActivityResultContracts.RequestPermission(), granted -> {
                String fname = pendingSaveFilename;
                String mime = pendingSaveMimeType;
                String b64 = pendingSaveBase64;
                pendingSaveFilename = null;
                pendingSaveMimeType = null;
                pendingSaveBase64 = null;
                if (fname != null && b64 != null) {
                    boolean canWritePublic = Boolean.TRUE.equals(granted);
                    fileIoExecutor.execute(() -> writeDecodedBase64File(fname, mime, b64, canWritePublic));
                }
            });

    @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
    @Override
    protected void onCreate(@Nullable Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        WindowCompat.setDecorFitsSystemWindows(getWindow(), false);

        rootContainer = new FrameLayout(this);
        swipeRefreshLayout = new SwipeRefreshLayout(this);
        swipeRefreshLayout.setColorSchemeColors(0xFF2563EB);
        rootContainer.addView(swipeRefreshLayout, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
        ));
        setContentView(rootContainer);

        boolean initialDark = (getResources().getConfiguration().uiMode
                & Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES;

        ViewCompat.setOnApplyWindowInsetsListener(rootContainer, (view, windowInsets) -> {
            Insets safeInsets = windowInsets.getInsets(
                    WindowInsetsCompat.Type.systemBars()
                            | WindowInsetsCompat.Type.displayCutout()
                            | WindowInsetsCompat.Type.ime()
            );
            view.setPadding(safeInsets.left, safeInsets.top, safeInsets.right, safeInsets.bottom);
            return WindowInsetsCompat.CONSUMED;
        });
        ViewCompat.requestApplyInsets(rootContainer);

        swipeRefreshLayout.setOnRefreshListener(() -> {
            if (webView == null) {
                swipeRefreshLayout.setRefreshing(false);
                return;
            }
            String currentUrl = webView.getUrl();
            if (currentUrl == null || currentUrl.startsWith("about:") || currentUrl.startsWith("data:")) {
                loadPrimaryOrReset();
                return;
            }
            webView.evaluateJavascript(
                    "(function(){var c=document.getElementById('callOverlay');return (c&&!c.classList.contains('hidden'))?'call':'ok';})();",
                    value -> {
                        if (isFinishing() || isDestroyed()) {
                            return;
                        }
                        if ("\"call\"".equals(value)) {
                            swipeRefreshLayout.setRefreshing(false);
                            Toast.makeText(
                                    MainActivity.this,
                                    "Во время звонка обновление отключено",
                                    Toast.LENGTH_SHORT
                            ).show();
                            return;
                        }
                        if (webView != null) {
                            webView.reload();
                        }
                    }
            );
        });
        swipeRefreshLayout.setOnChildScrollUpCallback((parent, child) ->
                !innerScrollAtTop || (webView != null && webView.getScrollY() > 0)
        );

        KrugFcmHelper.ensureNotificationChannel(this);
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG);
        applyRecentsPrivacyFlag();
        cleanupStaleCameraFiles();
        initWebView(initialDark ? "dark" : "light");
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                if (webView == null) {
                    setEnabled(false);
                    getOnBackPressedDispatcher().onBackPressed();
                    setEnabled(true);
                    return;
                }
                webView.evaluateJavascript(
                        "(function(){"
                                + "var lb=document.getElementById('lightboxOverlay');"
                                + "if(lb&&!lb.classList.contains('hidden')){document.getElementById('lightboxCloseBtn')?.click();return 'handled';}"
                                + "var ep=document.getElementById('emojiPicker');"
                                + "if(ep&&!ep.classList.contains('hidden')){document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));return 'handled';}"
                                + "var m=document.getElementById('modalBackdrop');"
                                + "if(m&&window.getComputedStyle(m).display!=='none'){document.getElementById('modalCloseBtn')?.click();return 'handled';}"
                                + "var sb=document.getElementById('searchBar');"
                                + "if(sb&&sb.style.display==='flex'){sb.style.display='none';return 'handled';}"
                                + "var sel=document.getElementById('selectionBar');"
                                + "if(sel&&!sel.classList.contains('hidden')){document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));return 'handled';}"
                                + "var a=document.getElementById('app');"
                                + "if(a&&a.classList.contains('chat-open')){document.getElementById('mobileBackBtn')?.click();return 'handled';}"
                                + "return 'pass';"
                                + "})();",
                        value -> {
                            if ("\"handled\"".equals(value) || isFinishing() || isDestroyed()) {
                                return;
                            }
                            if (webView != null && webView.canGoBack()) {
                                webView.goBack();
                            } else {
                                setEnabled(false);
                                getOnBackPressedDispatcher().onBackPressed();
                                setEnabled(true);
                            }
                        }
                );
            }
        });

        String restoredMirror = savedInstanceState != null
                ? normalizeServerUrl(savedInstanceState.getString(STATE_ACTIVE_SERVER_URL))
                : null;
        if (restoredMirror != null) {
            activeServerUrl = restoredMirror;
        }
        String restoredWebUrl = savedInstanceState != null
                ? resolveTrustedTargetUrl(savedInstanceState.getString(STATE_TRUSTED_WEB_URL))
                : null;
        String initialTarget = (savedInstanceState == null && getIntent() != null)
                ? resolveTrustedTargetUrl(getIntent().getStringExtra(KrugFcmHelper.EXTRA_TARGET_URL))
                : null;
        if (restoredWebUrl != null) {
            failedMirrorsInCycle.clear();
            if (activeServerUrl.isEmpty()) {
                activeServerUrl = getConfiguredServerUrl();
            }
            if (webView != null) {
                webView.loadUrl(restoredWebUrl);
            }
        } else if (initialTarget != null) {
            failedMirrorsInCycle.clear();
            activeServerUrl = getConfiguredServerUrl();
            if (webView != null) {
                webView.loadUrl(initialTarget);
            }
        } else {
            loadPrimaryOrReset();
        }
    }

    @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
    private void initWebView(String themeMode) {
        webView = new WebView(this);
        swipeRefreshLayout.addView(webView, new ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
        ));
        applyThemeToSystemBars(themeMode);

        CookieManager cookieManager = CookieManager.getInstance();
        cookieManager.setAcceptCookie(true);
        cookieManager.setAcceptThirdPartyCookies(webView, false);

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setCacheMode(WebSettings.LOAD_DEFAULT);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(true);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setSupportMultipleWindows(false);
        settings.setUseWideViewPort(true);
        settings.setLoadWithOverviewMode(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setUserAgentString(settings.getUserAgentString() + " KrugAndroid/" + BuildConfig.VERSION_NAME);
        updateWebViewCacheMode();

        webView.addJavascriptInterface(new KrugAndroidBridge(), "KrugAndroid");

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                if (request == null) {
                    return false;
                }
                Uri uri = request.getUrl();
                if (uri == null || uri.getScheme() == null) {
                    return false;
                }
                String scheme = uri.getScheme().toLowerCase(Locale.ROOT);
                if ("http".equals(scheme) || "https".equals(scheme)) {
                    if (isTrustedServerOrigin(uri)) {
                        return false;
                    }
                    if (request.isForMainFrame()) {
                        openExternalUri(uri);
                    }
                    return true;
                }
                openExternalUri(uri);
                return true;
            }

            @Override
            public void onPageStarted(WebView view, String url, Bitmap favicon) {
                super.onPageStarted(view, url, favicon);
                updateBridgeTrustState(url);
            }

            @Override
            public void doUpdateVisitedHistory(WebView view, String url, boolean isReload) {
                super.doUpdateVisitedHistory(view, url, isReload);
                updateBridgeTrustState(url);
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                super.onPageFinished(view, url);
                swipeRefreshLayout.setRefreshing(false);
                updateBridgeTrustState(url);
                CookieManager.getInstance().flush();
                if (url != null && (url.startsWith("http://") || url.startsWith("https://"))
                        && isTrustedServerOrigin(Uri.parse(url))) {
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
                    if (!isDeviceOnline() && !currentTrustedWebUrl.isEmpty()) {
                        updateWebViewCacheMode();
                        Toast.makeText(
                                MainActivity.this,
                                "Нет подключения к сети",
                                Toast.LENGTH_SHORT
                        ).show();
                        return;
                    }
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
            public void onReceivedHttpError(WebView view, WebResourceRequest request, WebResourceResponse errorResponse) {
                if (request == null || !request.isForMainFrame() || errorResponse == null) {
                    return;
                }
                int statusCode = errorResponse.getStatusCode();
                if (statusCode < 500 || !isTrustedServerOrigin(request.getUrl())) {
                    return;
                }
                swipeRefreshLayout.setRefreshing(false);
                String failedUrl = activeServerUrl.isEmpty() ? getConfiguredServerUrl() : activeServerUrl;
                failedMirrorsInCycle.add(failedUrl);
                String nextMirror = findNextUntriedMirror();
                if (nextMirror != null) {
                    activeServerUrl = nextMirror;
                    Toast.makeText(
                            MainActivity.this,
                            "Сервер недоступен (" + statusCode + "), переключение на зеркало",
                            Toast.LENGTH_SHORT
                    ).show();
                    view.loadUrl(nextMirror);
                    return;
                }
                if (currentTrustedWebUrl.isEmpty()) {
                    showConnectionErrorPage(failedUrl);
                }
            }

            @Override
            public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
                swipeRefreshLayout.setRefreshing(false);
                handler.cancel();
                String url = error != null && error.getUrl() != null ? error.getUrl() : activeServerUrl;
                Uri parsed = null;
                try {
                    parsed = url != null ? Uri.parse(url) : null;
                } catch (Exception ignored) {
                }
                if (parsed == null || !isTrustedServerOrigin(parsed)) {
                    Toast.makeText(
                            MainActivity.this,
                            "Соединение заблокировано: ошибка SSL-сертификата",
                            Toast.LENGTH_SHORT
                    ).show();
                    return;
                }
                if (isFinishing() || isDestroyed()) {
                    return;
                }
                String reason = describeSslError(error);
                new AlertDialog.Builder(MainActivity.this)
                        .setTitle("Ошибка SSL-сертификата")
                        .setMessage("Небезопасное соединение с " + url + " заблокировано.\nПричина: " + reason
                                + "\n\nИспользуйте корректный сертификат или выберите другой адрес сервера.")
                        .setPositiveButton("Настроить сервер", (d, w) -> showServerUrlDialog())
                        .setNeutralButton("Повторить", (d, w) -> loadPrimaryOrReset())
                        .setNegativeButton("Закрыть", (d, w) -> showConnectionErrorPage(url))
                        .show();
            }

            @Override
            public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                if (isFinishing() || isDestroyed()) {
                    return true;
                }
                float prevAlpha = view.getAlpha();
                String restoreUrl = !currentTrustedWebUrl.isEmpty()
                        ? currentTrustedWebUrl
                        : (activeServerUrl.isEmpty() ? getConfiguredServerUrl() : activeServerUrl);
                if (view == webView) {
                    webView = null;
                }
                try {
                    if (view.getParent() instanceof ViewGroup) {
                        ((ViewGroup) view.getParent()).removeView(view);
                    }
                    view.removeAllViews();
                    view.destroy();
                } catch (Exception ignored) {
                }
                Toast.makeText(MainActivity.this, "WebView перезапущен после сбоя", Toast.LENGTH_SHORT).show();
                boolean isDark = (getResources().getConfiguration().uiMode
                        & Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES;
                initWebView(isDark ? "dark" : "light");
                if (webView != null) {
                    webView.setAlpha(prevAlpha);
                    webView.loadUrl(restoreUrl);
                }
                return true;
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
                deleteFileQuietly(pendingCameraFile);
                pendingCameraFile = null;
                pendingCameraUri = null;
                pendingFileCallback = filePathCallback;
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
                    String scheme = downloadUri.getScheme() != null
                            ? downloadUri.getScheme().toLowerCase(Locale.ROOT)
                            : "";
                    if (!"http".equals(scheme) && !"https".equals(scheme)) {
                        return;
                    }
                    DownloadManager.Request req = new DownloadManager.Request(downloadUri);
                    if (!TextUtils.isEmpty(mimeType)) {
                        req.setMimeType(mimeType);
                    }
                    if (downloadUri.getUserInfo() == null && isTrustedServerOrigin(downloadUri)) {
                        String cookies = CookieManager.getInstance().getCookie(url);
                        if (cookies != null) {
                            req.addRequestHeader("Cookie", cookies);
                        }
                        if (DraftSyncWorker.isValidAuthToken(authToken)) {
                            req.addRequestHeader("Authorization", "Bearer " + authToken);
                        }
                    }
                    if (!TextUtils.isEmpty(userAgent)) {
                        req.addRequestHeader("User-Agent", userAgent);
                    }
                    String fileName = sanitizeFileName(URLUtil.guessFileName(url, contentDisposition, mimeType));
                    req.setTitle(fileName);
                    req.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q
                            || ContextCompat.checkSelfPermission(MainActivity.this, Manifest.permission.WRITE_EXTERNAL_STORAGE)
                                    == PackageManager.PERMISSION_GRANTED) {
                        req.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, fileName);
                    } else {
                        req.setDestinationInExternalFilesDir(MainActivity.this, Environment.DIRECTORY_DOWNLOADS, fileName);
                    }
                    DownloadManager dm = (DownloadManager) getSystemService(Context.DOWNLOAD_SERVICE);
                    if (dm != null) {
                        dm.enqueue(req);
                        if (!isFinishing() && !isDestroyed()) {
                            Toast.makeText(MainActivity.this, "Загрузка: " + fileName, Toast.LENGTH_SHORT).show();
                        }
                    }
                } catch (Exception e) {
                    if (!isFinishing() && !isDestroyed()) {
                        Toast.makeText(MainActivity.this, "Не удалось скачать файл", Toast.LENGTH_SHORT).show();
                    }
                }
            }
        });
    }

    @Override
    protected void onStart() {
        super.onStart();
        updateWebViewCacheMode();
        registerNetworkCallback();
        if (biometricLockHelper.shouldPromptOnStart(this)) {
            if (webView != null) {
                webView.setAlpha(0f);
            }
            promptBiometricLockScreen();
        } else if (webView != null && webView.getAlpha() < 1f) {
            webView.setAlpha(1f);
        }
    }

    private void promptBiometricLockScreen() {
        biometricLockHelper.promptUnlock(
                this,
                () -> {
                    if (webView != null) {
                        webView.setAlpha(1f);
                    }
                },
                (errorCode, errString) -> {
                    if (isFinishing() || isDestroyed()) {
                        return;
                    }
                    if (BiometricLockHelper.isLockoutError(errorCode)) {
                        new AlertDialog.Builder(this)
                                .setTitle("Разблокировка временно недоступна")
                                .setMessage(errString)
                                .setCancelable(false)
                                .setPositiveButton("Повторить", (d, w) -> promptBiometricLockScreen())
                                .setNegativeButton("Выйти", (d, w) -> finish())
                                .show();
                    } else if (BiometricLockHelper.isUserCancelError(errorCode)) {
                        finish();
                    } else {
                        Toast.makeText(this, errString, Toast.LENGTH_SHORT).show();
                        finish();
                    }
                }
        );
    }

    @Override
    protected void onStop() {
        unregisterNetworkCallback();
        biometricLockHelper.onAppStopped(this);
        super.onStop();
    }

    @Override
    protected void onSaveInstanceState(@NonNull Bundle outState) {
        super.onSaveInstanceState(outState);
        if (!activeServerUrl.isEmpty()) {
            outState.putString(STATE_ACTIVE_SERVER_URL, activeServerUrl);
        }
        String trusted = resolveTrustedTargetUrl(currentTrustedWebUrl);
        if (trusted != null) {
            outState.putString(STATE_TRUSTED_WEB_URL, trusted);
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        if (intent != null && webView != null) {
            String resolved = resolveTrustedTargetUrl(intent.getStringExtra(KrugFcmHelper.EXTRA_TARGET_URL));
            if (resolved != null) {
                webView.loadUrl(resolved);
            }
        }
    }

    @Nullable
    private String resolveTrustedTargetUrl(@Nullable String rawTarget) {
        String trimmed = KrugFcmHelper.sanitizeNotificationTargetUrl(rawTarget);
        if (trimmed == null) {
            return null;
        }
        try {
            Uri parsed = Uri.parse(trimmed);
            if (parsed.getScheme() == null) {
                if (parsed.getAuthority() != null) {
                    return null;
                }
                String baseRaw = activeServerUrl.isEmpty() ? getConfiguredServerUrl() : activeServerUrl;
                String base = normalizeServerUrl(baseRaw);
                if (base == null) {
                    return null;
                }
                String cleanPath = trimmed.startsWith("/") ? trimmed : "/" + trimmed;
                Uri combined = Uri.parse(base + cleanPath);
                return isTrustedServerOrigin(combined) ? combined.toString() : null;
            }
            String scheme = parsed.getScheme().toLowerCase(Locale.ROOT);
            if (!"http".equals(scheme) && !"https".equals(scheme)) {
                return null;
            }
            return isTrustedServerOrigin(parsed) ? parsed.toString() : null;
        } catch (Exception ignored) {
            return null;
        }
    }

    private void maybeRequestNotificationPermission() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            return;
        }
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS)
                == PackageManager.PERMISSION_GRANTED) {
            return;
        }
        SharedPreferences prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
        if (prefs.getBoolean(KEY_NOTIF_PERM_REQUESTED, false)) {
            return;
        }
        prefs.edit().putBoolean(KEY_NOTIF_PERM_REQUESTED, true).apply();
        notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS);
    }

    private void registerNetworkCallback() {
        if (networkCallbackRegistered || Build.VERSION.SDK_INT < Build.VERSION_CODES.N) {
            return;
        }
        try {
            ConnectivityManager cm = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm == null) {
                return;
            }
            if (networkCallback == null) {
                networkCallback = new ConnectivityManager.NetworkCallback() {
                    @Override
                    public void onAvailable(@NonNull Network network) {
                        runOnUiThread(() -> {
                            updateWebViewCacheMode();
                            if (showingInternalErrorPage && webView != null) {
                                loadPrimaryOrReset();
                            }
                        });
                    }

                    @Override
                    public void onLost(@NonNull Network network) {
                        runOnUiThread(MainActivity.this::updateWebViewCacheMode);
                    }

                    @Override
                    public void onCapabilitiesChanged(@NonNull Network network, @NonNull NetworkCapabilities caps) {
                        runOnUiThread(MainActivity.this::updateWebViewCacheMode);
                    }
                };
            }
            cm.registerDefaultNetworkCallback(networkCallback);
            networkCallbackRegistered = true;
        } catch (Exception ignored) {
        }
    }

    private void unregisterNetworkCallback() {
        if (!networkCallbackRegistered || networkCallback == null) {
            return;
        }
        try {
            ConnectivityManager cm = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm != null) {
                cm.unregisterNetworkCallback(networkCallback);
            }
        } catch (Exception ignored) {
        } finally {
            networkCallbackRegistered = false;
        }
    }

    private void updateWebViewCacheMode() {
        if (webView == null) {
            return;
        }
        boolean online = isDeviceOnline();
        webView.getSettings().setCacheMode(online ? WebSettings.LOAD_DEFAULT : WebSettings.LOAD_CACHE_ELSE_NETWORK);
    }

    private boolean isDeviceOnline() {
        try {
            ConnectivityManager cm = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm == null) {
                return true;
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                Network active = cm.getActiveNetwork();
                if (active == null) {
                    return false;
                }
                NetworkCapabilities caps = cm.getNetworkCapabilities(active);
                return caps != null && caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET);
            }
            android.net.NetworkInfo info = cm.getActiveNetworkInfo();
            return info != null && info.isConnected();
        } catch (Exception e) {
            return true;
        }
    }

    @Override
    protected void onDestroy() {
        unregisterNetworkCallback();
        if (pendingFileCallback != null) {
            pendingFileCallback.onReceiveValue(null);
            pendingFileCallback = null;
        }
        deleteFileQuietly(pendingCameraFile);
        pendingCameraFile = null;
        pendingCameraUri = null;
        pendingSaveFilename = null;
        pendingSaveMimeType = null;
        pendingSaveBase64 = null;
        if (pendingWebPermissionRequest != null) {
            pendingWebPermissionRequest.deny();
            pendingWebPermissionRequest = null;
            pendingWebPermissionResources = null;
        }
        fileIoExecutor.shutdown();
        if (webView != null) {
            webView.stopLoading();
            webView.removeJavascriptInterface("KrugAndroid");
            webView.setWebViewClient(null);
            webView.setWebChromeClient(null);
            if (webView.getParent() instanceof ViewGroup) {
                ((ViewGroup) webView.getParent()).removeView(webView);
            }
            webView.removeAllViews();
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }

    private void openExternalUri(Uri uri) {
        if (uri == null || uri.getScheme() == null) {
            return;
        }
        String scheme = uri.getScheme().toLowerCase(Locale.ROOT);
        if (!"http".equals(scheme)
                && !"https".equals(scheme)
                && !"mailto".equals(scheme)
                && !"tel".equals(scheme)
                && !"sms".equals(scheme)
                && !"tg".equals(scheme)) {
            return;
        }
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW, uri);
            intent.addCategory(Intent.CATEGORY_BROWSABLE);
            startActivity(intent);
        } catch (Exception ignored) {
        }
    }

    private void deleteFileQuietly(@Nullable File file) {
        if (file == null || fileIoExecutor.isShutdown()) {
            return;
        }
        try {
            fileIoExecutor.execute(() -> {
                try {
                    if (file.exists()) {
                        //noinspection ResultOfMethodCallIgnored
                        file.delete();
                    }
                } catch (Exception ignored) {
                }
            });
        } catch (RuntimeException ignored) {
        }
    }

    private void cleanupStaleCameraFiles() {
        fileIoExecutor.execute(() -> {
            try {
                File camDir = new File(getCacheDir(), "camera");
                if (!camDir.isDirectory()) {
                    return;
                }
                File[] files = camDir.listFiles();
                if (files == null) {
                    return;
                }
                long cutoff = System.currentTimeMillis() - (24L * 60L * 60L * 1000L);
                for (File f : files) {
                    if (f != null && f.isFile() && f.lastModified() < cutoff) {
                        //noinspection ResultOfMethodCallIgnored
                        f.delete();
                    }
                }
            } catch (Exception ignored) {
            }
        });
    }

    private void installScrollMonitor() {
        String js = "(function(){"
                + "if(window.__krugScrollHooked)return;"
                + "window.__krugScrollHooked=true;"
                + "var sel='#messages,#chatlist,#modalCard,#auth,.thread-replies-list,.tasks-list,.ws-modal-list,.mention-popup,.emoji-picker,.preview-text-box,.call-grid';"
                + "function checkTop(){"
                + "  if(!window.KrugAndroid||typeof window.KrugAndroid.setInnerScrollTop!=='function')return;"
                + "  var nodes=document.querySelectorAll(sel);"
                + "  for(var i=0;i<nodes.length;i++){"
                + "    var el=nodes[i];"
                + "    if(el&&el.offsetParent!==null&&el.scrollTop>4){window.KrugAndroid.setInnerScrollTop(false);return;}"
                + "  }"
                + "  var root=document.scrollingElement;"
                + "  window.KrugAndroid.setInnerScrollTop(!root||root.scrollTop<=4);"
                + "}"
                + "document.addEventListener('scroll',checkTop,true);"
                + "document.addEventListener('touchstart',checkTop,{passive:true,capture:true});"
                + "checkTop();"
                + "})();";
        if (webView != null) {
            webView.evaluateJavascript(js, null);
        }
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

    private boolean launchFileAndCameraChooser(@Nullable WebChromeClient.FileChooserParams params, boolean includeCamera) {
        if (params == null) {
            if (pendingFileCallback != null) {
                pendingFileCallback.onReceiveValue(null);
                pendingFileCallback = null;
            }
            return false;
        }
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
            deleteFileQuietly(pendingCameraFile);
            pendingCameraFile = null;
            pendingCameraUri = null;
            return false;
        }
    }

    @Nullable
    private Uri[] parseFileChooserResult(int resultCode, @NonNull Intent data) {
        android.content.ClipData clipData = data.getClipData();
        if (clipData != null && clipData.getItemCount() > 0) {
            List<Uri> collected = new ArrayList<>();
            for (int i = 0; i < clipData.getItemCount(); i++) {
                android.content.ClipData.Item item = clipData.getItemAt(i);
                if (item != null && item.getUri() != null) {
                    collected.add(item.getUri());
                }
            }
            if (!collected.isEmpty()) {
                return collected.toArray(new Uri[0]);
            }
        }
        return WebChromeClient.FileChooserParams.parseResult(resultCode, data);
    }

    @Nullable
    private Intent createCameraIntent() {
        File photoFile = null;
        try {
            File camDir = new File(getCacheDir(), "camera");
            if (!camDir.exists() && !camDir.mkdirs()) {
                return null;
            }
            String stamp = new SimpleDateFormat("yyyyMMdd_HHmmss", Locale.US).format(new Date());
            photoFile = File.createTempFile("krug_" + stamp + "_", ".jpg", camDir);
            Uri uri = FileProvider.getUriForFile(this, getPackageName() + ".fileprovider", photoFile);
            Intent camIntent = new Intent(MediaStore.ACTION_IMAGE_CAPTURE);
            camIntent.putExtra(MediaStore.EXTRA_OUTPUT, uri);
            camIntent.addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION | Intent.FLAG_GRANT_READ_URI_PERMISSION);
            if (camIntent.resolveActivity(getPackageManager()) != null) {
                pendingCameraFile = photoFile;
                pendingCameraUri = uri;
                return camIntent;
            }
            deleteFileQuietly(photoFile);
        } catch (Exception ignored) {
            deleteFileQuietly(photoFile);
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

    private int normalizedPort(@Nullable Uri uri) {
        if (uri == null) {
            return -1;
        }
        int port = uri.getPort();
        if (port > 0) {
            return port;
        }
        String scheme = uri.getScheme();
        if ("https".equalsIgnoreCase(scheme)) {
            return 443;
        }
        if ("http".equalsIgnoreCase(scheme)) {
            return 80;
        }
        return -1;
    }

    private boolean isSameOrigin(@Nullable Uri a, @Nullable Uri b) {
        if (a == null || b == null || a.getHost() == null || b.getHost() == null
                || a.getScheme() == null || b.getScheme() == null) {
            return false;
        }
        return a.getScheme().equalsIgnoreCase(b.getScheme())
                && a.getHost().equalsIgnoreCase(b.getHost())
                && normalizedPort(a) == normalizedPort(b);
    }

    private boolean isTrustedServerOrigin(@Nullable Uri originUri) {
        if (originUri == null || originUri.getHost() == null) {
            return false;
        }
        for (String candidate : getAllServerUrls()) {
            try {
                if (isSameOrigin(originUri, Uri.parse(candidate))) {
                    return true;
                }
            } catch (Exception ignored) {
            }
        }
        return isSameHostAsActiveServer(originUri);
    }

    private boolean isSameHostAsActiveServer(@Nullable Uri downloadUri) {
        if (downloadUri == null || downloadUri.getHost() == null) {
            return false;
        }
        String active = activeServerUrl.isEmpty() ? getConfiguredServerUrl() : activeServerUrl;
        try {
            return isSameOrigin(downloadUri, Uri.parse(active));
        } catch (Exception ignored) {
            return false;
        }
    }

    private void updateBridgeTrustState(@Nullable String url) {
        if (url != null && (url.startsWith("http://") || url.startsWith("https://"))) {
            showingInternalErrorPage = false;
            try {
                currentTrustedWebUrl = isTrustedServerOrigin(Uri.parse(url)) ? url : "";
            } catch (Exception e) {
                currentTrustedWebUrl = "";
            }
        } else if (!showingInternalErrorPage) {
            currentTrustedWebUrl = "";
        }
    }

    private boolean isBridgeOriginTrusted() {
        String url = currentTrustedWebUrl;
        if (url == null || url.isEmpty()) {
            return false;
        }
        try {
            return isTrustedServerOrigin(Uri.parse(url));
        } catch (Exception e) {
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
        String normalizedSaved = normalizeServerUrl(saved);
        if (normalizedSaved != null) {
            return normalizedSaved;
        }
        String normalizedDefault = normalizeServerUrl(BuildConfig.KRUG_SERVER_URL);
        return normalizedDefault != null ? normalizedDefault : BuildConfig.KRUG_SERVER_URL;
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
        if (trimmed.isEmpty() || trimmed.contains(" ") || trimmed.contains("\t")
                || trimmed.contains("\n") || trimmed.contains("\r") || trimmed.contains("\\")) {
            return null;
        }
        if (!trimmed.startsWith("http://") && !trimmed.startsWith("https://")) {
            return null;
        }
        while (trimmed.endsWith("/") && trimmed.length() > 8) {
            trimmed = trimmed.substring(0, trimmed.length() - 1);
        }
        try {
            Uri parsed = Uri.parse(trimmed);
            String host = parsed.getHost();
            if (host == null
                    || host.trim().isEmpty()
                    || parsed.getUserInfo() != null
                    || parsed.getQuery() != null
                    || parsed.getFragment() != null) {
                return null;
            }
            return trimmed;
        } catch (Exception e) {
            return null;
        }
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
        if (webView != null) {
            webView.loadUrl(activeServerUrl);
        }
    }

    private void showMirrorPickerDialog() {
        if (isFinishing() || isDestroyed()) {
            return;
        }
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
                    if (webView != null) {
                        webView.loadUrl(activeServerUrl);
                    }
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
                + "<meta name='viewport' content='width=device-width,initial-scale=1,viewport-fit=cover'>"
                + "<style>"
                + "body{margin:0;font-family:system-ui,sans-serif;background:#0b172d;color:#eef2ff;"
                + "display:flex;align-items:center;justify-content:center;min-height:100dvh;"
                + "padding:max(24px,env(safe-area-inset-top)) max(24px,env(safe-area-inset-right)) max(24px,env(safe-area-inset-bottom)) max(24px,env(safe-area-inset-left));box-sizing:border-box}"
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
        currentTrustedWebUrl = "";
        showingInternalErrorPage = true;
        applyThemeToSystemBars("dark");
        if (webView != null) {
            webView.loadDataWithBaseURL(null, html, "text/html", "UTF-8", null);
        }
    }

    private void showServerUrlDialog() {
        if (isFinishing() || isDestroyed()) {
            return;
        }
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
                    String rawMirrors = mirrorsInput.getText().toString().trim();
                    LinkedHashSet<String> validMirrors = new LinkedHashSet<>();
                    int skippedInvalid = 0;
                    if (!rawMirrors.isEmpty()) {
                        for (String token : rawMirrors.split("[,;\\r\\n]+")) {
                            String trimmed = token.trim();
                            if (trimmed.isEmpty()) {
                                continue;
                            }
                            String normalized = normalizeServerUrl(trimmed);
                            if (normalized != null) {
                                validMirrors.add(normalized);
                            } else {
                                skippedInvalid++;
                            }
                        }
                    }
                    String previousPrimary = getConfiguredServerUrl();
                    String normalizedMirrors = TextUtils.join("\n", validMirrors);
                    getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
                            .edit()
                            .putString(KEY_SERVER_URL, next)
                            .putString(KEY_MIRROR_URLS, normalizedMirrors)
                            .apply();
                    if (!next.equalsIgnoreCase(previousPrimary)) {
                        clearSessionForServerChange(next);
                    }
                    if (skippedInvalid > 0) {
                        Toast.makeText(
                                this,
                                "Сохранено (пропущено некорректных зеркал: " + skippedInvalid + ")",
                                Toast.LENGTH_LONG
                        ).show();
                    }
                    loadPrimaryOrReset();
                })
                .setNeutralButton("Сбросить", (dialog, which) -> {
                    String previousPrimary = getConfiguredServerUrl();
                    getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
                            .edit()
                            .remove(KEY_SERVER_URL)
                            .remove(KEY_MIRROR_URLS)
                            .apply();
                    String nextPrimary = getConfiguredServerUrl();
                    if (!nextPrimary.equalsIgnoreCase(previousPrimary)) {
                        clearSessionForServerChange(nextPrimary);
                    }
                    loadPrimaryOrReset();
                })
                .setNegativeButton("Отмена", null)
                .show();
    }

    private void clearSessionForServerChange(String nextServerUrl) {
        authToken = "";
        currentTrustedWebUrl = "";
        DraftSyncWorker.updateCredentials(this, nextServerUrl, "");
        KrugFcmHelper.clearFcmToken(this);
    }

    private void applyThemeToSystemBars(String theme) {
        boolean isDark = "dark".equalsIgnoreCase(theme);
        int barColor = isDark ? 0xFF111827 : 0xFFFFFFFF;
        if (rootContainer != null) {
            rootContainer.setBackgroundColor(barColor);
        }
        if (webView != null) {
            webView.setBackgroundColor(barColor);
        }
        WindowInsetsControllerCompat controller =
                WindowCompat.getInsetsController(getWindow(), getWindow().getDecorView());
        if (controller != null) {
            controller.setAppearanceLightStatusBars(!isDark);
            controller.setAppearanceLightNavigationBars(!isDark);
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP && Build.VERSION.SDK_INT < 35) {
            getWindow().setStatusBarColor(barColor);
            getWindow().setNavigationBarColor(barColor);
        }
    }

    static String sanitizeFileName(@Nullable String raw) {
        if (raw == null || raw.trim().isEmpty()) {
            return "krug_file";
        }
        String cleaned = raw
                .replaceAll("[\\u0000-\\u001F\\u007F]+", "")
                .replaceAll("[\\\\/:*?\"<>|]+", "_")
                .trim();
        while (cleaned.startsWith(".")) {
            cleaned = cleaned.substring(1).trim();
        }
        if (cleaned.isEmpty() || ".".equals(cleaned) || "..".equals(cleaned)) {
            return "krug_file";
        }
        if (cleaned.length() > MAX_SANITIZED_FILENAME_LEN) {
            int dotIdx = cleaned.lastIndexOf('.');
            if (dotIdx > 0 && cleaned.length() - dotIdx <= 16) {
                String ext = cleaned.substring(dotIdx);
                cleaned = cleaned.substring(0, MAX_SANITIZED_FILENAME_LEN - ext.length()) + ext;
            } else {
                cleaned = cleaned.substring(0, MAX_SANITIZED_FILENAME_LEN);
            }
        }
        return cleaned;
    }

    private String stripDataUrlPrefix(String rawBase64) {
        String trimmed = rawBase64.trim();
        if (trimmed.startsWith("data:")) {
            int commaIdx = trimmed.indexOf(',');
            if (commaIdx > 0 && commaIdx < 256) {
                return trimmed.substring(commaIdx + 1).trim();
            }
        }
        return trimmed;
    }

    private void streamBase64ToOutput(String cleanBase64, OutputStream out) throws IOException {
        InputStream asciiIn = new InputStream() {
            private int index = 0;
            private final int length = cleanBase64.length();

            @Override
            public int read() {
                if (index >= length) {
                    return -1;
                }
                return cleanBase64.charAt(index++) & 0x7F;
            }

            @Override
            public int read(@NonNull byte[] b, int off, int len) {
                if (len <= 0) {
                    return 0;
                }
                if (index >= length) {
                    return -1;
                }
                int count = Math.min(len, length - index);
                for (int i = 0; i < count; i++) {
                    b[off + i] = (byte) (cleanBase64.charAt(index++) & 0x7F);
                }
                return count;
            }
        };
        byte[] buf = new byte[8192];
        try (Base64InputStream b64In = new Base64InputStream(asciiIn, Base64.DEFAULT)) {
            long totalWritten = 0;
            int read;
            while ((read = b64In.read(buf)) != -1) {
                totalWritten += read;
                if (totalWritten > MAX_BASE64_SAVE_BYTES) {
                    throw new IOException("Файл превышает допустимый размер");
                }
                out.write(buf, 0, read);
            }
        }
    }

    private void applyRecentsPrivacyFlag() {
        if (BiometricLockHelper.isEnabled(this)) {
            getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        } else {
            getWindow().clearFlags(WindowManager.LayoutParams.FLAG_SECURE);
        }
    }

    private void writeDecodedBase64File(String safeName, String safeMime, String cleanBase64, boolean allowPublicStorage) {
        Uri insertedUri = null;
        ContentResolver resolver = null;
        File legacyTarget = null;
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                ContentValues values = new ContentValues();
                values.put(MediaStore.Downloads.DISPLAY_NAME, safeName);
                values.put(MediaStore.Downloads.MIME_TYPE, safeMime);
                values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
                resolver = getContentResolver();
                insertedUri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                if (insertedUri == null) {
                    throw new IOException("MediaStore insert failed");
                }
                try (OutputStream out = resolver.openOutputStream(insertedUri)) {
                    if (out == null) {
                        throw new IOException("Failed to open output stream");
                    }
                    streamBase64ToOutput(cleanBase64, out);
                }
            } else {
                File downloadsDir = allowPublicStorage
                        ? Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS)
                        : getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
                if (downloadsDir == null) {
                    downloadsDir = getCacheDir();
                }
                if (!downloadsDir.exists() && !downloadsDir.mkdirs()) {
                    throw new IOException("Cannot create downloads directory");
                }
                legacyTarget = new File(downloadsDir, safeName);
                try (FileOutputStream fos = new FileOutputStream(legacyTarget)) {
                    streamBase64ToOutput(cleanBase64, fos);
                }
            }
            runOnUiThread(() -> {
                if (!isFinishing() && !isDestroyed()) {
                    Toast.makeText(MainActivity.this, "Сохранено в Загрузки: " + safeName, Toast.LENGTH_SHORT).show();
                }
            });
        } catch (Exception e) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q && insertedUri != null && resolver != null) {
                try {
                    resolver.delete(insertedUri, null, null);
                } catch (Exception ignored) {
                }
            }
            if (legacyTarget != null && legacyTarget.exists()) {
                try {
                    //noinspection ResultOfMethodCallIgnored
                    legacyTarget.delete();
                } catch (Exception ignored) {
                }
            }
            runOnUiThread(() -> {
                if (!isFinishing() && !isDestroyed()) {
                    Toast.makeText(MainActivity.this, "Ошибка сохранения файла", Toast.LENGTH_SHORT).show();
                }
            });
        }
    }

    public class KrugAndroidBridge {
        @JavascriptInterface
        public String getServerUrl() {
            if (!isBridgeOriginTrusted()) {
                return "";
            }
            return activeServerUrl.isEmpty() ? getConfiguredServerUrl() : activeServerUrl;
        }

        @JavascriptInterface
        public String getMirrorUrls() {
            if (!isBridgeOriginTrusted()) {
                return "";
            }
            return TextUtils.join("\n", getAllServerUrls());
        }

        @JavascriptInterface
        public void retryLoad() {
            if (!isBridgeOriginTrusted() && !showingInternalErrorPage) {
                return;
            }
            runOnUiThread(() -> {
                if (isBridgeOriginTrusted() || showingInternalErrorPage) {
                    loadPrimaryOrReset();
                }
            });
        }

        @JavascriptInterface
        public void openServerSettings() {
            if (!isBridgeOriginTrusted() && !showingInternalErrorPage) {
                return;
            }
            runOnUiThread(() -> {
                if (isBridgeOriginTrusted() || showingInternalErrorPage) {
                    showServerUrlDialog();
                }
            });
        }

        @JavascriptInterface
        public void openMirrorPicker() {
            if (!isBridgeOriginTrusted() && !showingInternalErrorPage) {
                return;
            }
            runOnUiThread(() -> {
                if (isBridgeOriginTrusted() || showingInternalErrorPage) {
                    showMirrorPickerDialog();
                }
            });
        }

        @JavascriptInterface
        public void syncAuthToken(String token) {
            if (!isBridgeOriginTrusted()) {
                return;
            }
            String clean = token == null ? "" : token.trim();
            if (!clean.isEmpty() && !DraftSyncWorker.isValidAuthToken(clean)) {
                authToken = "";
                String base = activeServerUrl.isEmpty() ? getConfiguredServerUrl() : activeServerUrl;
                DraftSyncWorker.updateCredentials(MainActivity.this, base, "");
                return;
            }
            authToken = clean;
            String base = activeServerUrl.isEmpty() ? getConfiguredServerUrl() : activeServerUrl;
            DraftSyncWorker.updateCredentials(MainActivity.this, base, authToken);
            if (!authToken.isEmpty()) {
                runOnUiThread(MainActivity.this::maybeRequestNotificationPermission);
            }
        }

        @JavascriptInterface
        public boolean isBiometricAvailable() {
            if (!isBridgeOriginTrusted()) {
                return false;
            }
            return BiometricLockHelper.isAvailable(MainActivity.this);
        }

        @JavascriptInterface
        public boolean isBiometricLockEnabled() {
            if (!isBridgeOriginTrusted()) {
                return false;
            }
            return BiometricLockHelper.isEnabled(MainActivity.this);
        }

        @JavascriptInterface
        public boolean setBiometricLockEnabled(boolean enabled) {
            if (!isBridgeOriginTrusted()) {
                return false;
            }
            boolean applied = BiometricLockHelper.setEnabled(MainActivity.this, enabled);
            runOnUiThread(MainActivity.this::applyRecentsPrivacyFlag);
            return applied;
        }

        @JavascriptInterface
        public void promptBiometricUnlock() {
            if (!isBridgeOriginTrusted()) {
                return;
            }
            runOnUiThread(() -> {
                if (isBridgeOriginTrusted() && BiometricLockHelper.isAvailable(MainActivity.this)) {
                    biometricLockHelper.promptUnlock(MainActivity.this, () -> {}, () -> {});
                }
            });
        }

        @JavascriptInterface
        public void enqueueBackgroundDraft(long chatId, String text, String updatedAt, String clientId) {
            if (!isBridgeOriginTrusted() || TextUtils.isEmpty(authToken)) {
                return;
            }
            String base = activeServerUrl.isEmpty() ? getConfiguredServerUrl() : activeServerUrl;
            DraftSyncWorker.enqueueDraft(MainActivity.this, base, authToken, chatId, text, updatedAt, clientId);
        }

        @JavascriptInterface
        public boolean isFcmAvailable() {
            if (!isBridgeOriginTrusted()) {
                return false;
            }
            return KrugFcmHelper.isFcmSdkPresent();
        }

        @JavascriptInterface
        public String getFcmToken() {
            if (!isBridgeOriginTrusted()) {
                return "";
            }
            return KrugFcmHelper.getCachedFcmToken(MainActivity.this);
        }

        @JavascriptInterface
        public void showNativeNotification(String title, String body, String targetUrl) {
            if (!isBridgeOriginTrusted()) {
                return;
            }
            String safeTarget = resolveTrustedTargetUrl(targetUrl);
            int nid = (int) (System.currentTimeMillis() & 0x7fffffff);
            KrugFcmHelper.showMessageNotification(MainActivity.this, title, body, safeTarget, nid);
        }

        @JavascriptInterface
        public void setThemeMode(String theme) {
            if (!isBridgeOriginTrusted()) {
                return;
            }
            runOnUiThread(() -> {
                if (isBridgeOriginTrusted()) {
                    applyThemeToSystemBars(theme);
                }
            });
        }

        @JavascriptInterface
        public void setInnerScrollTop(boolean atTop) {
            if (!isBridgeOriginTrusted()) {
                return;
            }
            innerScrollAtTop = atTop;
        }

        @JavascriptInterface
        public void saveBase64File(String filename, String mimeType, String base64Data) {
            if (!isBridgeOriginTrusted() || base64Data == null || base64Data.trim().isEmpty()) {
                return;
            }
            String safeName = sanitizeFileName(filename);
            String safeMime = (mimeType == null || mimeType.trim().isEmpty())
                    ? "application/octet-stream"
                    : mimeType.trim();
            String cleanBase64 = stripDataUrlPrefix(base64Data);
            long estimatedBytes = (cleanBase64.length() * 3L) / 4L;
            if (estimatedBytes > MAX_BASE64_SAVE_BYTES) {
                runOnUiThread(() ->
                        Toast.makeText(MainActivity.this, "Файл слишком большой для сохранения", Toast.LENGTH_SHORT).show()
                );
                return;
            }
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q
                    && ContextCompat.checkSelfPermission(MainActivity.this, Manifest.permission.WRITE_EXTERNAL_STORAGE)
                            != PackageManager.PERMISSION_GRANTED) {
                runOnUiThread(() -> {
                    if (!isBridgeOriginTrusted()) {
                        return;
                    }
                    if (pendingSaveBase64 != null) {
                        Toast.makeText(
                                MainActivity.this,
                                "Сохранение во внутреннюю папку приложения",
                                Toast.LENGTH_SHORT
                        ).show();
                        fileIoExecutor.execute(() -> writeDecodedBase64File(safeName, safeMime, cleanBase64, false));
                        return;
                    }
                    pendingSaveFilename = safeName;
                    pendingSaveMimeType = safeMime;
                    pendingSaveBase64 = cleanBase64;
                    storagePermissionLauncher.launch(Manifest.permission.WRITE_EXTERNAL_STORAGE);
                });
                return;
            }
            fileIoExecutor.execute(() -> writeDecodedBase64File(safeName, safeMime, cleanBase64, true));
        }
    }
}
