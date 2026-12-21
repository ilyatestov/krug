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
    private static final long LOCK_GRACE_PERIOD_MS = 15_000L;

    private long lastBackgroundedAtMs = 0L;
    private boolean locked = false;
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
                .apply();
        return next;
    }

    public void onAppStopped(Context context) {
        if (isEnabled(context)) {
            lastBackgroundedAtMs = System.currentTimeMillis();
        }
    }

    public boolean shouldPromptOnStart(Context context) {
        if (!isEnabled(context) || !isAvailable(context)) {
            locked = false;
            return false;
        }
        if (locked) {
            return true;
        }
        if (lastBackgroundedAtMs > 0L
                && (System.currentTimeMillis() - lastBackgroundedAtMs) >= LOCK_GRACE_PERIOD_MS) {
            locked = true;
            return true;
        }
        return false;
    }

    public void promptUnlock(
            @NonNull AppCompatActivity activity,
            @NonNull Runnable onSuccess,
            @NonNull Runnable onCancel
    ) {
        if (promptShowing) {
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
                        locked = false;
                        lastBackgroundedAtMs = 0L;
                        onSuccess.run();
                    }

                    @Override
                    public void onAuthenticationError(int errorCode, @NonNull CharSequence errString) {
                        promptShowing = false;
                        onCancel.run();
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

        prompt.authenticate(info);
    }
}
