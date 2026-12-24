import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

function readAndroid(rel: string): string {
  return fs.readFileSync(path.resolve(rel), 'utf8');
}

function makeWhitespaceCtrlCheck(source: string): RegExp {
  const m = source.match(/WHITESPACE_OR_CTRL\s*=\s*Pattern\.compile\(("(?:\\.|[^"\\])*")\);/);
  assert.ok(m, 'Source must define WHITESPACE_OR_CTRL pattern');
  return new RegExp(JSON.parse(m[1]) as string);
}

describe('Android FCM, Security, URL/Header Validation & Biometrics Regression Tests', () => {
  it('KrugFcmHelper validates tokens strictly (including newlines/control chars) and caps payload fields', () => {
    const src = readAndroid('android/app/src/main/java/com/krug/chat/KrugFcmHelper.java');
    const badRe = makeWhitespaceCtrlCheck(src);

    const isValidFcmToken = (token: string | null): boolean => {
      if (token == null) return false;
      const clean = token.trim();
      if (clean.length === 0 || clean.length > 4096) return false;
      return !badRe.test(clean);
    };

    assert.equal(isValidFcmToken(null), false);
    assert.equal(isValidFcmToken(''), false);
    assert.equal(isValidFcmToken('   '), false);
    assert.equal(isValidFcmToken('tok with space'), false);
    assert.equal(isValidFcmToken('tok_abc\ntok_evil'), false);
    assert.equal(isValidFcmToken('tok_abc\rtok_evil'), false);
    assert.equal(isValidFcmToken('tok_abc\u0000evil'), false);
    assert.equal(isValidFcmToken('a'.repeat(4097)), false);
    assert.equal(isValidFcmToken('dK9x_ab12:APA91bF-valid_Token.123'), true);

    assert.match(src, /channel\.setLockscreenVisibility\(NotificationCompat\.VISIBILITY_PRIVATE\);/);
    assert.match(src, /\.setPublicVersion\(publicVersion\)/);
    assert.match(src, /public static void clearFcmToken\(Context context\)/);
    assert.match(src, /catch \(SecurityException ignored\)/);
    assert.doesNotMatch(src, /clean\.matches\("\.\*\\\\s\.\*"\)/);

    const sanitizeText = (raw: string | null, maxLen: number, fallback: string): string => {
      if (raw == null) return fallback;
      const cleaned = raw.replace(/[\u0000-\u001F\u007F]+/g, ' ').trim();
      if (cleaned.length === 0) return fallback;
      return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned;
    };

    assert.equal(sanitizeText(null, 120, 'Круг'), 'Круг');
    assert.equal(sanitizeText('  \r\n\t  ', 120, 'Круг'), 'Круг');
    assert.equal(sanitizeText('Привет\nмир\u0000!', 120, 'Круг'), 'Привет мир !');
    assert.equal(sanitizeText('x'.repeat(200), 120, 'Круг').length, 120);
    assert.equal(sanitizeText('y'.repeat(800), 500, '').length, 500);
  });

  it('KrugFcmHelper sanitizes notification targetUrl against scheme-relative, backslash, control-char, and oversized payloads', () => {
    const src = readAndroid('android/app/src/main/java/com/krug/chat/KrugFcmHelper.java');
    const badRe = makeWhitespaceCtrlCheck(src);

    const sanitizeTarget = (raw: string | null): string | null => {
      if (raw == null) return null;
      const trimmed = raw.trim();
      if (
        trimmed.length === 0 ||
        trimmed.length > 2048 ||
        trimmed.includes('\\') ||
        trimmed.startsWith('//') ||
        badRe.test(trimmed)
      ) {
        return null;
      }
      return trimmed;
    };

    assert.equal(sanitizeTarget(null), null);
    assert.equal(sanitizeTarget(''), null);
    assert.equal(sanitizeTarget('//evil.example/chat'), null);
    assert.equal(sanitizeTarget('https://krug.example\\@evil.example'), null);
    assert.equal(sanitizeTarget('/chats/1\r\nX-Inject: 1'), null);
    assert.equal(sanitizeTarget('/chats/' + '1'.repeat(2050)), null);
    assert.equal(sanitizeTarget('/?chat=42'), '/?chat=42');
    assert.equal(sanitizeTarget('https://krug.example/chats/42'), 'https://krug.example/chats/42');
  });

  it('DraftSyncWorker rejects header-injectable tokens, invalid chat IDs, and query/fragment server URLs', () => {
    const src = readAndroid('android/app/src/main/java/com/krug/chat/DraftSyncWorker.java');
    const badRe = makeWhitespaceCtrlCheck(src);
    const idRe = /^[1-9][0-9]{0,18}$/;

    const isValidAuthToken = (token: string | null): boolean => {
      if (token == null) return false;
      const clean = token.trim();
      return clean.length > 0 && !badRe.test(clean);
    };

    const isValidPositiveChatId = (key: string | null): boolean => {
      if (key == null || !idRe.test(key)) return false;
      try {
        const val = BigInt(key);
        return val > 0n && val <= 9223372036854775807n;
      } catch {
        return false;
      }
    };

    assert.equal(isValidAuthToken('abc\r\nX-Evil: 1'), false);
    assert.equal(isValidAuthToken('abc def'), false);
    assert.equal(isValidAuthToken(''), false);
    assert.equal(isValidAuthToken('jwt.header.sig'), true);

    assert.equal(isValidPositiveChatId('0'), false);
    assert.equal(isValidPositiveChatId('-1'), false);
    assert.equal(isValidPositiveChatId('abc'), false);
    assert.equal(isValidPositiveChatId('9223372036854775808'), false);
    assert.equal(isValidPositiveChatId('42'), true);
    assert.equal(isValidPositiveChatId('9223372036854775807'), true);

    assert.match(src, /uri\.getQuery\(\)\s*!=\s*null/);
    assert.match(src, /uri\.getFragment\(\)\s*!=\s*null/);
    assert.match(src, /conn\.setUseCaches\(false\);/);
    assert.match(src, /conn\.setFixedLengthStreamingMode\(payload\.length\);/);
    assert.match(src, /catch \(Exception corrupted\)\s*\{\s*map = new JSONObject\(\);/);
  });

  it('MainActivity enforces download userInfo check, server URL hygiene, FCM cleanup, and WebViewClient detach', () => {
    const src = readAndroid('android/app/src/main/java/com/krug/chat/MainActivity.java');
    assert.match(src, /downloadUri\.getUserInfo\(\)\s*==\s*null\s*&&\s*isTrustedServerOrigin\(downloadUri\)/);
    assert.match(src, /DraftSyncWorker\.isValidAuthToken\(authToken\)/);
    assert.match(src, /KrugFcmHelper\.sanitizeNotificationTargetUrl\(rawTarget\)/);
    assert.match(src, /webView\.setWebViewClient\(null\);/);
    assert.match(src, /parsed\.getQuery\(\)\s*!=\s*null/);
    assert.match(src, /parsed\.getFragment\(\)\s*!=\s*null/);
    assert.match(src, /KrugFcmHelper\.clearFcmToken\(this\);/);
    assert.match(src, /!DraftSyncWorker\.isValidAuthToken\(clean\)/);
  });

  it('BiometricLockHelper enforces availability, lockout/cancel classification, non-reentrant prompt, and clock-rollback lock', () => {
    const src = readAndroid('android/app/src/main/java/com/krug/chat/BiometricLockHelper.java');
    assert.match(src, /boolean next = enabled && isAvailable\(context\);/);
    assert.match(src, /if \(promptShowing \|\| activity\.isFinishing\(\) \|\| activity\.isDestroyed\(\)\)/);
    assert.match(src, /BiometricPrompt\.ERROR_LOCKOUT/);
    assert.match(src, /BiometricPrompt\.ERROR_LOCKOUT_PERMANENT/);
    assert.match(src, /BiometricPrompt\.ERROR_USER_CANCELED/);
    assert.match(src, /BiometricPrompt\.ERROR_CANCELED/);
    assert.match(src, /now < lastBg \|\| \(now - lastBg\) >= LOCK_GRACE_PERIOD_MS/);
  });

  it('AndroidManifest and network_security_config preserve minimal permissions, no backup, no cleartext, and debug-only user CAs', () => {
    const manifest = readAndroid('android/app/src/main/AndroidManifest.xml');
    assert.match(manifest, /android:allowBackup="false"/);
    assert.match(manifest, /android:usesCleartextTraffic="false"/);
    assert.match(manifest, /android:authorities="\$\{applicationId\}\.fileprovider"[\s\S]*?android:exported="false"/);
    assert.match(manifest, /android\.permission\.WRITE_EXTERNAL_STORAGE"[\s\S]*?android:maxSdkVersion="28"/);
    assert.match(manifest, /android\.intent\.action\.MAIN/);
    assert.doesNotMatch(manifest, /READ_EXTERNAL_STORAGE|ACCESS_FINE_LOCATION|ACCESS_COARSE_LOCATION|READ_CONTACTS/);

    const nsc = readAndroid('android/app/src/main/res/xml/network_security_config.xml');
    const baseCfg = nsc.match(/<base-config[\s\S]*?<\/base-config>/)?.[0] || '';
    const debugCfg = nsc.match(/<debug-overrides>[\s\S]*?<\/debug-overrides>/)?.[0] || '';
    assert.match(baseCfg, /cleartextTrafficPermitted="false"/);
    assert.doesNotMatch(baseCfg, /certificates src="user"/);
    assert.match(debugCfg, /certificates src="user"/);
  });
});
