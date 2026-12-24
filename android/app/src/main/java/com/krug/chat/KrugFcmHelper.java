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

/**
 * Optional native notification & FCM helper.
 * Works gracefully even when Firebase / google-services.json is not bundled.
 */
public final class KrugFcmHelper {
    public static final String CHANNEL_MESSAGES_ID = "krug_messages";
    public static final String EXTRA_TARGET_URL = "krug_target_url";
    private static final String PREFS_NAME = "krug_prefs";
    private static final String KEY_FCM_TOKEN = "fcm_token";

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

    public static void saveFcmToken(Context context, @Nullable String token) {
        String clean = token == null ? "" : token.trim();
        if (!clean.isEmpty() && clean.matches(".*\\s.*")) {
            return;
        }
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .edit()
                .putString(KEY_FCM_TOKEN, clean)
                .apply();
    }

    public static void showMessageNotification(
            Context context,
            String title,
            String body,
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
        if (targetUrl != null && !targetUrl.trim().isEmpty()) {
            intent.putExtra(EXTRA_TARGET_URL, targetUrl.trim());
        }

        int pendingFlags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            pendingFlags |= PendingIntent.FLAG_IMMUTABLE;
        }
        PendingIntent pendingIntent = PendingIntent.getActivity(context, notificationId, intent, pendingFlags);

        NotificationCompat.Builder builder = new NotificationCompat.Builder(context, CHANNEL_MESSAGES_ID)
                .setSmallIcon(R.drawable.ic_stat_krug)
                .setColor(ContextCompat.getColor(context, R.color.krug_primary))
                .setContentTitle(title == null || title.trim().isEmpty() ? "Круг" : title.trim())
                .setContentText(body == null ? "" : body)
                .setCategory(NotificationCompat.CATEGORY_MESSAGE)
                .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setAutoCancel(true)
                .setContentIntent(pendingIntent);

        NotificationManagerCompat.from(context).notify(notificationId, builder.build());
    }
}
