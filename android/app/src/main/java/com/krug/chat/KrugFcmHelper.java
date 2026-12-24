package com.krug.chat;

import android.Manifest;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;

import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.content.ContextCompat;

import java.util.regex.Pattern;

/**
 * Optional native notification & FCM helper.
 * Works gracefully even when Firebase / google-services.json is not bundled.
 */
public final class KrugFcmHelper {
    public static final String CHANNEL_MESSAGES_ID = "krug_messages";
    public static final String EXTRA_TARGET_URL = "krug_target_url";
    private static final String PREFS_NAME = "krug_prefs";
    private static final String KEY_FCM_TOKEN = "fcm_token";
    private static final int MAX_FCM_TOKEN_LEN = 4096;
    private static final int MAX_NOTIF_TITLE_LEN = 120;
    private static final int MAX_NOTIF_BODY_LEN = 500;
    private static final int MAX_TARGET_URL_LEN = 2048;
    private static final Pattern WHITESPACE_OR_CTRL = Pattern.compile("[\\s\\u0000-\\u001F\\u007F]");

    private KrugFcmHelper() {
    }

    public static void ensureNotificationChannel(Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            return;
        }
        NotificationManager nm = context.getSystemService(NotificationManager.class);
        if (nm == null) {
            return;
        }
        NotificationChannel existing = nm.getNotificationChannel(CHANNEL_MESSAGES_ID);
        if (existing != null) {
            return;
        }
        NotificationChannel channel = new NotificationChannel(
                CHANNEL_MESSAGES_ID,
                "Сообщения «Круг»",
                NotificationManager.IMPORTANCE_HIGH
        );
        channel.setDescription("Входящие сообщения и уведомления при свёрнутом приложении");
        channel.setLockscreenVisibility(NotificationCompat.VISIBILITY_PRIVATE);
        nm.createNotificationChannel(channel);
    }

    public static boolean isFcmSdkPresent() {
        try {
            Class.forName("com.google.firebase.messaging.FirebaseMessaging");
            return true;
        } catch (ClassNotFoundException e) {
            return false;
        }
    }

    public static String getCachedFcmToken(Context context) {
        return context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .getString(KEY_FCM_TOKEN, "");
    }

    public static void clearFcmToken(Context context) {
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .edit()
                .remove(KEY_FCM_TOKEN)
                .apply();
    }

    static boolean isValidFcmToken(@Nullable String token) {
        if (token == null) {
            return false;
        }
        String clean = token.trim();
        if (clean.isEmpty() || clean.length() > MAX_FCM_TOKEN_LEN) {
            return false;
        }
        return !WHITESPACE_OR_CTRL.matcher(clean).find();
    }

    static String sanitizeNotificationText(@Nullable String raw, int maxLen, String fallback) {
        if (raw == null) {
            return fallback;
        }
        String cleaned = raw.replaceAll("[\\u0000-\\u001F\\u007F]+", " ").trim();
        if (cleaned.isEmpty()) {
            return fallback;
        }
        return cleaned.length() > maxLen ? cleaned.substring(0, maxLen) : cleaned;
    }

    @Nullable
    static String sanitizeNotificationTargetUrl(@Nullable String raw) {
        if (raw == null) {
            return null;
        }
        String trimmed = raw.trim();
        if (trimmed.isEmpty()
                || trimmed.length() > MAX_TARGET_URL_LEN
                || trimmed.contains("\\")
                || trimmed.startsWith("//")
                || WHITESPACE_OR_CTRL.matcher(trimmed).find()) {
            return null;
        }
        return trimmed;
    }

    public static void saveFcmToken(Context context, @Nullable String token) {
        String clean = token == null ? "" : token.trim();
        if (clean.isEmpty()) {
            clearFcmToken(context);
            return;
        }
        if (!isValidFcmToken(clean)) {
            return;
        }
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .edit()
                .putString(KEY_FCM_TOKEN, clean)
                .apply();
    }

    public static void showMessageNotification(
            Context context,
            @Nullable String title,
            @Nullable String body,
            @Nullable String targetUrl,
            int notificationId
    ) {
        ensureNotificationChannel(context);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
                && ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED) {
            return;
        }

        Intent intent = new Intent(context, MainActivity.class);
        intent.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        String safeTarget = sanitizeNotificationTargetUrl(targetUrl);
        if (safeTarget != null) {
            intent.putExtra(EXTRA_TARGET_URL, safeTarget);
        }

        int pendingFlags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            pendingFlags |= PendingIntent.FLAG_IMMUTABLE;
        }
        PendingIntent pendingIntent = PendingIntent.getActivity(context, notificationId, intent, pendingFlags);

        String safeTitle = sanitizeNotificationText(title, MAX_NOTIF_TITLE_LEN, "Круг");
        String safeBody = sanitizeNotificationText(body, MAX_NOTIF_BODY_LEN, "");

        android.app.Notification publicVersion = new NotificationCompat.Builder(context, CHANNEL_MESSAGES_ID)
                .setSmallIcon(R.drawable.ic_stat_krug)
                .setColor(ContextCompat.getColor(context, R.color.krug_primary))
                .setContentTitle("Круг")
                .setContentText("Новое сообщение")
                .setCategory(NotificationCompat.CATEGORY_MESSAGE)
                .build();

        NotificationCompat.Builder builder = new NotificationCompat.Builder(context, CHANNEL_MESSAGES_ID)
                .setSmallIcon(R.drawable.ic_stat_krug)
                .setColor(ContextCompat.getColor(context, R.color.krug_primary))
                .setContentTitle(safeTitle)
                .setContentText(safeBody)
                .setCategory(NotificationCompat.CATEGORY_MESSAGE)
                .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
                .setPublicVersion(publicVersion)
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setAutoCancel(true)
                .setContentIntent(pendingIntent);

        try {
            NotificationManagerCompat.from(context).notify(notificationId, builder.build());
        } catch (SecurityException ignored) {
        }
    }
}
