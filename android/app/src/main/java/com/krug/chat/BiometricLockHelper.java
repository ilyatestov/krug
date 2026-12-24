package com.krug.chat;

import android.content.Context;
import android.content.SharedPreferences;

import androidx.annotation.NonNull;
import androidx.appcompat.app.AppCompatActivity;
import androidx.biometric.BiometricManager;
import androidx.biometric.BiometricPrompt;
import androidx.core.content.ContextCompat;

/**
 * Optional biometric / device credential unlock helper using androidx.biometric.
 * Disabled by default until enabled by the user.
 */
public final class BiometricLockHelper {
    private static final String PREFS_NAME = "krug_prefs";
    private static final String KEY_BIOMETRIC_ENABLED = "biometric_lock_enabled";
    private static final String KEY_LAST_BACKGROUNDED_MS = "biometric_last_bg_ms";
    private static final String KEY_LOCKED = "biometric_locked";
    private static final long LOCK_GRACE_PERIOD_MS = 15_000L;

    public interface ErrorCallback {
        void onError(int errorCode, @NonNull CharSequence errString);
    }

    private boolean promptShowing = false;

    public static boolean isAvailable(Context context) {
        BiometricManager bm = BiometricManager.from(context);
        int res = bm.canAuthenticate(
                BiometricManager.Authenticators.BIOMETRIC_STRONG
                        | BiometricManager.Authenticators.DEVICE_CREDENTIAL
        );
        return res == BiometricManager.BIOMETRIC_SUCCESS;
    }

    public static boolean isEnabled(Context context) {
        SharedPreferences prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        return prefs.getBoolean(KEY_BIOMETRIC_ENABLED, false);
    }

    public static boolean setEnabled(Context context, boolean enabled) {
        boolean next = enabled && isAvailable(context);
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .edit()
                .putBoolean(KEY_BIOMETRIC_ENABLED, next)
                .putBoolean(KEY_LOCKED, false)
                .putLong(KEY_LAST_BACKGROUNDED_MS, 0L)
                .apply();
        return next;
    }

    public void onAppStopped(Context context) {
        if (isEnabled(context)) {
            context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                    .edit()
                    .putLong(KEY_LAST_BACKGROUNDED_MS, System.currentTimeMillis())
                    .apply();
        }
    }

    public boolean shouldPromptOnStart(Context context) {
        SharedPreferences prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        if (!isEnabled(context) || !isAvailable(context)) {
            prefs.edit()
                    .putBoolean(KEY_LOCKED, false)
                    .putLong(KEY_LAST_BACKGROUNDED_MS, 0L)
                    .apply();
            return false;
        }
        if (prefs.getBoolean(KEY_LOCKED, false)) {
            return true;
        }
        long lastBg = prefs.getLong(KEY_LAST_BACKGROUNDED_MS, 0L);
        long now = System.currentTimeMillis();
        if (lastBg > 0L && (now < lastBg || (now - lastBg) >= LOCK_GRACE_PERIOD_MS)) {
            prefs.edit().putBoolean(KEY_LOCKED, true).apply();
            return true;
        }
        return false;
    }

    public void promptUnlock(
            @NonNull AppCompatActivity activity,
            @NonNull Runnable onSuccess,
            @NonNull Runnable onCancel
    ) {
        promptUnlock(activity, onSuccess, (errorCode, errString) -> onCancel.run());
    }

    public void promptUnlock(
            @NonNull AppCompatActivity activity,
            @NonNull Runnable onSuccess,
            @NonNull ErrorCallback onError
    ) {
        if (promptShowing || activity.isFinishing() || activity.isDestroyed()) {
            return;
        }
        promptShowing = true;
        BiometricPrompt prompt = new BiometricPrompt(
                activity,
                ContextCompat.getMainExecutor(activity),
                new BiometricPrompt.AuthenticationCallback() {
                    @Override
                    public void onAuthenticationSucceeded(@NonNull BiometricPrompt.AuthenticationResult result) {
                        promptShowing = false;
                        activity.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                                .edit()
                                .putBoolean(KEY_LOCKED, false)
                                .putLong(KEY_LAST_BACKGROUNDED_MS, 0L)
                                .apply();
                        onSuccess.run();
                    }

                    @Override
                    public void onAuthenticationError(int errorCode, @NonNull CharSequence errString) {
                        promptShowing = false;
                        onError.onError(errorCode, errString);
                    }

                    @Override
                    public void onAuthenticationFailed() {
                        // BiometricPrompt handles retry feedback natively.
                    }
                }
        );

        BiometricPrompt.PromptInfo info = new BiometricPrompt.PromptInfo.Builder()
                .setTitle("Разблокировка «Круг»")
                .setSubtitle("Подтвердите личность для входа в чаты")
                .setAllowedAuthenticators(
                        BiometricManager.Authenticators.BIOMETRIC_STRONG
                                | BiometricManager.Authenticators.DEVICE_CREDENTIAL
                )
                .build();

        try {
            prompt.authenticate(info);
        } catch (Exception e) {
            promptShowing = false;
            onError.onError(BiometricPrompt.ERROR_HW_UNAVAILABLE, "Не удалось запустить биометрию");
        }
    }

    public static boolean isLockoutError(int errorCode) {
        return errorCode == BiometricPrompt.ERROR_LOCKOUT
                || errorCode == BiometricPrompt.ERROR_LOCKOUT_PERMANENT;
    }

    public static boolean isUserCancelError(int errorCode) {
        return errorCode == BiometricPrompt.ERROR_USER_CANCELED
                || errorCode == BiometricPrompt.ERROR_NEGATIVE_BUTTON
                || errorCode == BiometricPrompt.ERROR_CANCELED;
    }
}
