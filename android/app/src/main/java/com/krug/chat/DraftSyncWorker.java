package com.krug.chat;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;

import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.work.BackoffPolicy;
import androidx.work.Constraints;
import androidx.work.ExistingWorkPolicy;
import androidx.work.NetworkType;
import androidx.work.OneTimeWorkRequest;
import androidx.work.WorkManager;
import androidx.work.Worker;
import androidx.work.WorkerParameters;

import org.json.JSONObject;

import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.TimeUnit;
import java.util.regex.Pattern;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/**
 * Background WorkManager worker that flushes pending offline draft updates
 * to PUT {serverUrl}/chats/{chatId}/draft once network connectivity returns.
 */
public class DraftSyncWorker extends Worker {
    private static final String PREFS_DRAFTS = "krug_pending_drafts";
    private static final String KEY_QUEUE_JSON = "queue_json";
    private static final String KEY_SYNC_TOKEN_LEGACY = "sync_token";
    private static final String KEY_SYNC_TOKEN_ENC = "sync_token_enc";
    private static final String KEY_SYNC_SERVER_URL = "sync_server_url";
    private static final String WORK_NAME = "krug_draft_sync_work";
    private static final String ANDROID_KEYSTORE = "AndroidKeyStore";
    private static final String KEYSTORE_ALIAS = "krug_draft_sync_aes_key";
    private static final String AES_GCM_TRANSFORMATION = "AES/GCM/NoPadding";
    private static final Pattern POSITIVE_ID_PATTERN = Pattern.compile("^[1-9][0-9]{0,18}$");
    private static final Pattern WHITESPACE_OR_CTRL = Pattern.compile("[\\s\\u0000-\\u001F\\u007F]");
    private static final int MAX_RETRY_ATTEMPTS = 5;
    private static final Object QUEUE_LOCK = new Object();

    enum SyncAction {
        REMOVE,
        CLEAR_AUTH_AND_FAIL,
        RETRY
    }

    static SyncAction classifyHttpStatus(int status) {
        if (status >= 200 && status < 300) {
            return SyncAction.REMOVE;
        }
        if (status == 400 || status == 403 || status == 404) {
            return SyncAction.REMOVE;
        }
        if (status == 401) {
            return SyncAction.CLEAR_AUTH_AND_FAIL;
        }
        if (status >= 300 && status < 400) {
            return SyncAction.RETRY;
        }
        return SyncAction.RETRY;
    }

    public DraftSyncWorker(@NonNull Context context, @NonNull WorkerParameters params) {
        super(context, params);
    }

    static boolean isValidAuthToken(@Nullable String token) {
        if (token == null) {
            return false;
        }
        String clean = token.trim();
        return !clean.isEmpty() && !WHITESPACE_OR_CTRL.matcher(clean).find();
    }

    static boolean isValidPositiveChatId(@Nullable String chatIdKey) {
        if (chatIdKey == null || !POSITIVE_ID_PATTERN.matcher(chatIdKey).matches()) {
            return false;
        }
        try {
            return Long.parseLong(chatIdKey) > 0L;
        } catch (NumberFormatException e) {
            return false;
        }
    }

    public static void updateCredentials(Context context, String serverUrl, String authToken) {
        String cleanUrl = normalizeValidServerUrl(serverUrl);
        String cleanToken = authToken == null ? "" : authToken.trim();
        boolean validToken = isValidAuthToken(cleanToken);
        String encrypted = validToken ? encryptToken(cleanToken) : null;
        SharedPreferences prefs = context.getSharedPreferences(PREFS_DRAFTS, Context.MODE_PRIVATE);
        synchronized (QUEUE_LOCK) {
            SharedPreferences.Editor editor = prefs.edit();
            editor.putString(KEY_SYNC_SERVER_URL, cleanUrl);
            editor.remove(KEY_SYNC_TOKEN_LEGACY);
            if (!validToken || encrypted == null) {
                editor.remove(KEY_SYNC_TOKEN_ENC);
                editor.remove(KEY_QUEUE_JSON);
            } else {
                editor.putString(KEY_SYNC_TOKEN_ENC, encrypted);
            }
            editor.apply();
        }
    }

    public static void enqueueDraft(
            Context context,
            String serverUrl,
            String authToken,
            long chatId,
            String text,
            String updatedAt,
            String clientId
    ) {
        String cleanUrl = normalizeValidServerUrl(serverUrl);
        String cleanToken = authToken == null ? "" : authToken.trim();
        if (chatId <= 0 || cleanUrl.isEmpty() || !isValidAuthToken(cleanToken)) {
            return;
        }
        String encrypted = encryptToken(cleanToken);
        if (encrypted == null) {
            return;
        }
        SharedPreferences prefs = context.getSharedPreferences(PREFS_DRAFTS, Context.MODE_PRIVATE);
        try {
            synchronized (QUEUE_LOCK) {
                String raw = prefs.getString(KEY_QUEUE_JSON, "{}");
                JSONObject map;
                try {
                    map = new JSONObject(raw == null || raw.isEmpty() ? "{}" : raw);
                } catch (Exception corrupted) {
                    map = new JSONObject();
                }
                JSONObject entry = new JSONObject();
                entry.put("text", text == null ? "" : text);
                entry.put("updated_at", updatedAt == null ? "" : updatedAt);
                entry.put("client_id", clientId == null ? "android_bg" : clientId);
                map.put(String.valueOf(chatId), entry);

                prefs.edit()
                        .putString(KEY_QUEUE_JSON, map.toString())
                        .putString(KEY_SYNC_SERVER_URL, cleanUrl)
                        .putString(KEY_SYNC_TOKEN_ENC, encrypted)
                        .remove(KEY_SYNC_TOKEN_LEGACY)
                        .apply();
            }

            Constraints constraints = new Constraints.Builder()
                    .setRequiredNetworkType(NetworkType.CONNECTED)
                    .build();
            OneTimeWorkRequest req = new OneTimeWorkRequest.Builder(DraftSyncWorker.class)
                    .setConstraints(constraints)
                    .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 15, TimeUnit.SECONDS)
                    .build();
            WorkManager.getInstance(context).enqueueUniqueWork(
                    WORK_NAME,
                    ExistingWorkPolicy.REPLACE,
                    req
            );
        } catch (Exception ignored) {
        }
    }

    @NonNull
    @Override
    public Result doWork() {
        SharedPreferences prefs = getApplicationContext().getSharedPreferences(PREFS_DRAFTS, Context.MODE_PRIVATE);
        String serverUrl;
        String token;
        String encSnapshot;
        String raw;
        synchronized (QUEUE_LOCK) {
            serverUrl = normalizeValidServerUrl(prefs.getString(KEY_SYNC_SERVER_URL, ""));
            token = readAndMigrateToken(prefs);
            encSnapshot = prefs.getString(KEY_SYNC_TOKEN_ENC, "");
            if (encSnapshot == null) {
                encSnapshot = "";
            }
            raw = prefs.getString(KEY_QUEUE_JSON, "{}");
        }
        if (serverUrl.isEmpty() || !isValidAuthToken(token) || encSnapshot.isEmpty()) {
            return Result.success();
        }
        if (raw == null || raw.isEmpty() || "{}".equals(raw)) {
            return Result.success();
        }

        boolean needsRetry = false;
        Map<String, String> removedSnapshots = new HashMap<>();
        Set<String> invalidKeys = new HashSet<>();
        try {
            JSONObject map = new JSONObject(raw);
            List<String> keys = new ArrayList<>();
            Iterator<String> it = map.keys();
            while (it.hasNext()) {
                keys.add(it.next());
            }

            for (String chatIdKey : keys) {
                if (isStopped()) {
                    needsRetry = true;
                    break;
                }
                if (!isValidPositiveChatId(chatIdKey)) {
                    if (chatIdKey != null) {
                        invalidKeys.add(chatIdKey);
                    }
                    continue;
                }
                JSONObject entry = map.optJSONObject(chatIdKey);
                if (entry == null) {
                    invalidKeys.add(chatIdKey);
                    continue;
                }
                String entryJson = entry.toString();
                URL url = new URL(serverUrl + "/chats/" + chatIdKey + "/draft");
                HttpURLConnection conn = (HttpURLConnection) url.openConnection();
                try {
                    byte[] payload = entryJson.getBytes(StandardCharsets.UTF_8);
                    conn.setInstanceFollowRedirects(false);
                    conn.setUseCaches(false);
                    conn.setConnectTimeout(6000);
                    conn.setReadTimeout(8000);
                    conn.setRequestMethod("PUT");
                    conn.setDoOutput(true);
                    conn.setFixedLengthStreamingMode(payload.length);
                    conn.setRequestProperty("Content-Type", "application/json; charset=UTF-8");
                    conn.setRequestProperty("Accept", "application/json");
                    conn.setRequestProperty("Authorization", "Bearer " + token);

                    try (OutputStream out = conn.getOutputStream()) {
                        out.write(payload);
                    }
                    int status = conn.getResponseCode();
                    SyncAction action = classifyHttpStatus(status);
                    if (action == SyncAction.REMOVE) {
                        removedSnapshots.put(chatIdKey, entryJson);
                    } else if (action == SyncAction.CLEAR_AUTH_AND_FAIL) {
                        synchronized (QUEUE_LOCK) {
                            String latestUrl = normalizeValidServerUrl(prefs.getString(KEY_SYNC_SERVER_URL, ""));
                            String latestEnc = prefs.getString(KEY_SYNC_TOKEN_ENC, "");
                            if (serverUrl.equals(latestUrl) && encSnapshot.equals(latestEnc)) {
                                clearStoredCredentialsAndQueue(prefs);
                            }
                        }
                        return Result.failure();
                    } else {
                        needsRetry = true;
                    }
                } catch (Exception e) {
                    needsRetry = true;
                } finally {
                    conn.disconnect();
                }
            }

            mergeQueueRemovals(prefs, serverUrl, removedSnapshots, invalidKeys);
        } catch (Exception e) {
            return getRunAttemptCount() >= MAX_RETRY_ATTEMPTS ? Result.failure() : Result.retry();
        }

        if (!needsRetry) {
            return Result.success();
        }
        return getRunAttemptCount() >= MAX_RETRY_ATTEMPTS ? Result.failure() : Result.retry();
    }

    private static void mergeQueueRemovals(
            SharedPreferences prefs,
            String serverUrl,
            Map<String, String> removedSnapshots,
            Set<String> invalidKeys
    ) {
        if (removedSnapshots.isEmpty() && invalidKeys.isEmpty()) {
            return;
        }
        synchronized (QUEUE_LOCK) {
            String latestUrl = normalizeValidServerUrl(prefs.getString(KEY_SYNC_SERVER_URL, ""));
            String latestEnc = prefs.getString(KEY_SYNC_TOKEN_ENC, "");
            if (latestEnc == null || latestEnc.isEmpty() || !serverUrl.equals(latestUrl)) {
                return;
            }
            try {
                String latestRaw = prefs.getString(KEY_QUEUE_JSON, "{}");
                JSONObject latestMap = new JSONObject(latestRaw == null || latestRaw.isEmpty() ? "{}" : latestRaw);
                boolean changed = false;
                for (String invalidKey : invalidKeys) {
                    if (latestMap.has(invalidKey)
                            && (!isValidPositiveChatId(invalidKey)
                                    || latestMap.optJSONObject(invalidKey) == null)) {
                        latestMap.remove(invalidKey);
                        changed = true;
                    }
                }
                for (Map.Entry<String, String> entry : removedSnapshots.entrySet()) {
                    String chatIdKey = entry.getKey();
                    String sentJson = entry.getValue();
                    JSONObject currentEntry = latestMap.optJSONObject(chatIdKey);
                    if (currentEntry != null && sentJson.equals(currentEntry.toString())) {
                        latestMap.remove(chatIdKey);
                        changed = true;
                    }
                }
                if (changed) {
                    prefs.edit().putString(KEY_QUEUE_JSON, latestMap.toString()).apply();
                }
            } catch (Exception ignored) {
            }
        }
    }

    private static void clearStoredCredentialsAndQueue(SharedPreferences prefs) {
        prefs.edit()
                .remove(KEY_SYNC_TOKEN_ENC)
                .remove(KEY_SYNC_TOKEN_LEGACY)
                .remove(KEY_QUEUE_JSON)
                .apply();
    }

    static String normalizeValidServerUrl(@Nullable String raw) {
        if (raw == null) {
            return "";
        }
        String trimmed = raw.trim();
        if (trimmed.isEmpty() || WHITESPACE_OR_CTRL.matcher(trimmed).find() || trimmed.contains("\\")) {
            return "";
        }
        while (trimmed.endsWith("/") && trimmed.length() > 8) {
            trimmed = trimmed.substring(0, trimmed.length() - 1);
        }
        try {
            URI uri = URI.create(trimmed);
            String scheme = uri.getScheme();
            String host = uri.getHost();
            if (scheme == null
                    || host == null
                    || host.isEmpty()
                    || uri.getUserInfo() != null
                    || uri.getQuery() != null
                    || uri.getFragment() != null) {
                return "";
            }
            if (!"http".equalsIgnoreCase(scheme) && !"https".equalsIgnoreCase(scheme)) {
                return "";
            }
            return trimmed;
        } catch (Exception e) {
            return "";
        }
    }

    private static String readAndMigrateToken(SharedPreferences prefs) {
        String enc = prefs.getString(KEY_SYNC_TOKEN_ENC, "");
        if (enc != null && !enc.isEmpty()) {
            String decrypted = decryptToken(enc);
            if (!decrypted.isEmpty()) {
                if (prefs.contains(KEY_SYNC_TOKEN_LEGACY)) {
                    prefs.edit().remove(KEY_SYNC_TOKEN_LEGACY).apply();
                }
                return decrypted;
            }
        }
        String legacy = prefs.getString(KEY_SYNC_TOKEN_LEGACY, "");
        if (legacy != null && !legacy.trim().isEmpty()) {
            String clean = legacy.trim();
            String migrated = encryptToken(clean);
            SharedPreferences.Editor editor = prefs.edit().remove(KEY_SYNC_TOKEN_LEGACY);
            if (migrated != null) {
                editor.putString(KEY_SYNC_TOKEN_ENC, migrated);
                editor.apply();
                return clean;
            }
            editor.remove(KEY_SYNC_TOKEN_ENC).apply();
        }
        return "";
    }

    @Nullable
    private static SecretKey getOrCreateKey() {
        try {
            KeyStore ks = KeyStore.getInstance(ANDROID_KEYSTORE);
            ks.load(null);
            if (ks.containsAlias(KEYSTORE_ALIAS)) {
                KeyStore.Entry entry = ks.getEntry(KEYSTORE_ALIAS, null);
                if (entry instanceof KeyStore.SecretKeyEntry) {
                    return ((KeyStore.SecretKeyEntry) entry).getSecretKey();
                }
            }
            KeyGenerator kg = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE);
            kg.init(new KeyGenParameterSpec.Builder(
                    KEYSTORE_ALIAS,
                    KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT
            )
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                    .setKeySize(256)
                    .build());
            return kg.generateKey();
        } catch (Exception e) {
            return null;
        }
    }

    @Nullable
    private static String encryptToken(String plain) {
        try {
            SecretKey key = getOrCreateKey();
            if (key == null) {
                return null;
            }
            Cipher cipher = Cipher.getInstance(AES_GCM_TRANSFORMATION);
            cipher.init(Cipher.ENCRYPT_MODE, key);
            byte[] iv = cipher.getIV();
            byte[] ciphertext = cipher.doFinal(plain.getBytes(StandardCharsets.UTF_8));
            if (iv == null || iv.length < 12 || iv.length > 16) {
                return null;
            }
            byte[] combined = new byte[1 + iv.length + ciphertext.length];
            combined[0] = (byte) iv.length;
            System.arraycopy(iv, 0, combined, 1, iv.length);
            System.arraycopy(ciphertext, 0, combined, 1 + iv.length, ciphertext.length);
            return Base64.encodeToString(combined, Base64.NO_WRAP);
        } catch (Exception e) {
            return null;
        }
    }

    private static String decryptToken(String encoded) {
        try {
            SecretKey key = getOrCreateKey();
            if (key == null) {
                return "";
            }
            byte[] combined = Base64.decode(encoded, Base64.NO_WRAP);
            if (combined.length < 1 + 12 + 16) {
                return "";
            }
            int ivLen = combined[0] & 0xFF;
            if (ivLen < 12 || ivLen > 16 || combined.length <= 1 + ivLen) {
                return "";
            }
            byte[] iv = new byte[ivLen];
            byte[] ciphertext = new byte[combined.length - 1 - ivLen];
            System.arraycopy(combined, 1, iv, 0, ivLen);
            System.arraycopy(combined, 1 + ivLen, ciphertext, 0, ciphertext.length);
            Cipher cipher = Cipher.getInstance(AES_GCM_TRANSFORMATION);
            cipher.init(Cipher.DECRYPT_MODE, key, new GCMParameterSpec(128, iv));
            return new String(cipher.doFinal(ciphertext), StandardCharsets.UTF_8);
        } catch (Exception e) {
            return "";
        }
    }
}
