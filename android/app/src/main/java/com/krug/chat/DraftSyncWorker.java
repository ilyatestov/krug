package com.krug.chat;

import android.content.Context;
import android.content.SharedPreferences;

import androidx.annotation.NonNull;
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
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Iterator;
import java.util.List;

/**
 * Background WorkManager worker that flushes pending offline draft updates
 * to PUT {serverUrl}/chats/{chatId}/draft once network connectivity returns.
 */
public class DraftSyncWorker extends Worker {
    private static final String PREFS_DRAFTS = "krug_pending_drafts";
    private static final String KEY_QUEUE_JSON = "queue_json";
    private static final String KEY_SYNC_TOKEN = "sync_token";
    private static final String KEY_SYNC_SERVER_URL = "sync_server_url";
    private static final String WORK_NAME = "krug_draft_sync_work";

    public DraftSyncWorker(@NonNull Context context, @NonNull WorkerParameters params) {
        super(context, params);
    }

    public static void updateCredentials(Context context, String serverUrl, String authToken) {
        SharedPreferences prefs = context.getSharedPreferences(PREFS_DRAFTS, Context.MODE_PRIVATE);
        SharedPreferences.Editor editor = prefs.edit();
        editor.putString(KEY_SYNC_SERVER_URL, serverUrl == null ? "" : serverUrl.trim());
        editor.putString(KEY_SYNC_TOKEN, authToken == null ? "" : authToken.trim());
        if (authToken == null || authToken.trim().isEmpty()) {
            editor.remove(KEY_QUEUE_JSON);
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
        if (chatId <= 0 || authToken == null || authToken.trim().isEmpty()) {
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
                    .putString(KEY_SYNC_SERVER_URL, serverUrl == null ? "" : serverUrl.trim())
                    .putString(KEY_SYNC_TOKEN, authToken.trim())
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
        String serverUrl = prefs.getString(KEY_SYNC_SERVER_URL, "");
        String token = prefs.getString(KEY_SYNC_TOKEN, "");
        String raw = prefs.getString(KEY_QUEUE_JSON, "{}");
        if (serverUrl == null || serverUrl.isEmpty() || token == null || token.isEmpty()) {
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
                JSONObject entry = map.optJSONObject(chatIdKey);
                if (entry == null) {
                    map.remove(chatIdKey);
                    continue;
                }
                String base = serverUrl.endsWith("/") ? serverUrl.substring(0, serverUrl.length() - 1) : serverUrl;
                URL url = new URL(base + "/chats/" + chatIdKey + "/draft");
                HttpURLConnection conn = (HttpURLConnection) url.openConnection();
                try {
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
                    if ((status >= 200 && status < 300) || status == 400 || status == 403 || status == 404) {
                        map.remove(chatIdKey);
                    } else if (status == 401) {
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
}
