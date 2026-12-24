package com.krug.chat;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;

import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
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
import java.util.Iterator;
import java.util.List;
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

    public DraftSyncWorker(@NonNull Context context, @NonNull WorkerParameters params) {
        super(context, params);
    }

    public static void updateCredentials(Context context, String serverUrl, String authToken) {
        SharedPreferences prefs = context.getSharedPreferences(PREFS_DRAFTS, Context.MODE_PRIVATE);
        SharedPreferences.Editor editor = prefs.edit();
        String cleanUrl = normalizeValidServerUrl(serverUrl);
        String cleanToken = authToken == null ? "" : authToken.trim();
        editor.putString(KEY_SYNC_SERVER_URL, cleanUrl);
        editor.remove(KEY_SYNC_TOKEN_LEGACY);
        if (cleanToken.isEmpty()) {
            editor.remove(KEY_SYNC_TOKEN_ENC);
            editor.remove(KEY_QUEUE_JSON);
        } else {
            String encrypted = encryptToken(cleanToken);
            if (encrypted != null) {
                editor.putString(KEY_SYNC_TOKEN_ENC, encrypted);
            } else {
                editor.remove(KEY_SYNC_TOKEN_ENC);
                editor.remove(KEY_QUEUE_JSON);
            }
        }
        editor.apply();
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
        if (chatId <= 0 || cleanUrl.isEmpty() || cleanToken.isEmpty()) {
            return;
        }
        String encrypted = encryptToken(cleanToken);
        if (encrypted == null) {
            return;
        }
        SharedPreferences prefs = context.getSharedPreferences(PREFS_DRAFTS, Context.MODE_PRIVATE);
        try {
            String raw = prefs.getString(KEY_QUEUE_JSON, "{}");
            JSONObject map = new JSONObject(raw == null || raw.isEmpty() ? "{}" : raw);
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

            Constraints constraints = new Constraints.Builder()
                    .setRequiredNetworkType(NetworkType.CONNECTED)
                    .build();
            OneTimeWorkRequest req = new OneTimeWorkRequest.Builder(DraftSyncWorker.class)
                    .setConstraints(constraints)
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
        String serverUrl = normalizeValidServerUrl(prefs.getString(KEY_SYNC_SERVER_URL, ""));
        String token = readAndMigrateToken(prefs);
        String raw = prefs.getString(KEY_QUEUE_JSON, "{}");
        if (serverUrl.isEmpty() || token.isEmpty()) {
            return Result.success();
        }
        if (raw == null || raw.isEmpty() || "{}".equals(raw)) {
            return Result.success();
        }

        boolean needsRetry = false;
        try {
            JSONObject map = new JSONObject(raw);
            List<String> keys = new ArrayList<>();
            Iterator<String> it = map.keys();
            while (it.hasNext()) {
                keys.add(it.next());
            }

            for (String chatIdKey : keys) {
                if (chatIdKey == null || !POSITIVE_ID_PATTERN.matcher(chatIdKey).matches()) {
                    map.remove(chatIdKey);
                    continue;
                }
                JSONObject entry = map.optJSONObject(chatIdKey);
                if (entry == null) {
                    map.remove(chatIdKey);
                    continue;
                }
                URL url = new URL(serverUrl + "/chats/" + chatIdKey + "/draft");
                HttpURLConnection conn = (HttpURLConnection) url.openConnection();
                try {
                    conn.setInstanceFollowRedirects(false);
                    conn.setConnectTimeout(6000);
                    conn.setReadTimeout(8000);
                    conn.setRequestMethod("PUT");
                    conn.setDoOutput(true);
                    conn.setRequestProperty("Content-Type", "application/json; charset=UTF-8");
                    conn.setRequestProperty("Authorization", "Bearer " + token);

                    byte[] payload = entry.toString().getBytes(StandardCharsets.UTF_8);
                    try (OutputStream out = conn.getOutputStream()) {
                        out.write(payload);
                    }
                    int status = conn.getResponseCode();
                    if ((status >= 200 && status < 300)
                            || (status >= 300 && status < 400)
                            || status == 400
                            || status == 403
                            || status == 404) {
                        map.remove(chatIdKey);
                    } else if (status == 401) {
                        clearStoredCredentialsAndQueue(prefs);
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

            prefs.edit().putString(KEY_QUEUE_JSON, map.toString()).apply();
        } catch (Exception e) {
            return Result.retry();
        }

        return needsRetry ? Result.retry() : Result.success();
    }

    private static void clearStoredCredentialsAndQueue(SharedPreferences prefs) {
        prefs.edit()
                .remove(KEY_SYNC_TOKEN_ENC)
                .remove(KEY_SYNC_TOKEN_LEGACY)
                .remove(KEY_QUEUE_JSON)
                .apply();
    }

    private static String normalizeValidServerUrl(@Nullable String raw) {
        if (raw == null) {
            return "";
        }
        String trimmed = raw.trim();
        if (trimmed.isEmpty()) {
            return "";
        }
        while (trimmed.endsWith("/") && trimmed.length() > 8) {
            trimmed = trimmed.substring(0, trimmed.length() - 1);
        }
        try {
            URI uri = URI.create(trimmed);
            String scheme = uri.getScheme();
            String host = uri.getHost();
            if (scheme == null || host == null || host.isEmpty() || uri.getUserInfo() != null) {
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
