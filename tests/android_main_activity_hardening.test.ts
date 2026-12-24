import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

function loadMainActivitySource(): string {
  return fs.readFileSync(
    path.resolve('android/app/src/main/java/com/krug/chat/MainActivity.java'),
    'utf8'
  );
}

function compileSanitizeFileNameFromJava(source: string): (raw: string | null | undefined) => string {
  const maxMatch = source.match(/MAX_SANITIZED_FILENAME_LEN\s*=\s*(\d+)/);
  assert.ok(maxMatch, 'MainActivity.java must define MAX_SANITIZED_FILENAME_LEN');
  const maxLen = Number(maxMatch[1]);

  const methodMatch = source.match(
    /static\s+String\s+sanitizeFileName\s*\([^)]*\)\s*\{([\s\S]*?)\n    \}/
  );
  assert.ok(methodMatch, 'MainActivity.java must define static String sanitizeFileName');

  // Execute the Java sanitization logic in JS with matching semantics
  const jsBody = methodMatch[1]
    .replace(/\bString\s+/g, 'let ')
    .replace(/\bint\s+/g, 'let ')
    .replace(/\.replaceAll\(/g, '.replace(')
    .replace(/\.isEmpty\(\)/g, '.length === 0')
    .replace(/\.equals\(([^)]+)\)/g, ' === $1')
    .replace(/\.substring\(/g, '.slice(')
    .replace(/\.length\(\)/g, '.length')
    .replace(/\.replace\(("(?:\\.|[^"\\])*")/g, (_, quoted) => {
      const pattern = JSON.parse(quoted) as string;
      return `.replace(new RegExp(${JSON.stringify(pattern)}, "g")`;
    })
    .replace(/MAX_SANITIZED_FILENAME_LEN/g, String(maxLen));

  const fn = new Function('raw', jsBody) as (raw: string | null | undefined) => string;
  return (raw) => fn(raw == null ? null : raw);
}

describe('Android MainActivity security and lifecycle hardening', () => {
  it('clears authToken, currentTrustedWebUrl, and DraftSyncWorker credentials when primary server URL changes', () => {
    const src = loadMainActivitySource();
    assert.match(src, /private void clearSessionForServerChange\(String nextServerUrl\)/);
    assert.match(src, /clearSessionForServerChange\(next\);/);
    assert.match(src, /clearSessionForServerChange\(nextPrimary\);/);

    const clearIdx = src.indexOf('private void clearSessionForServerChange');
    const clearBlock = src.slice(clearIdx, clearIdx + 300);
    assert.match(clearBlock, /authToken\s*=\s*"";/);
    assert.match(clearBlock, /currentTrustedWebUrl\s*=\s*"";/);
    assert.match(clearBlock, /DraftSyncWorker\.updateCredentials\(this,\s*nextServerUrl,\s*""\);/);
  });

  it('preserves active mirror and trusted URL across Activity recreation without replaying stale notification intents', () => {
    const src = loadMainActivitySource();
    assert.match(src, /protected void onSaveInstanceState\(@NonNull Bundle outState\)/);
    assert.match(src, /outState\.putString\(STATE_ACTIVE_SERVER_URL,\s*activeServerUrl\)/);
    assert.match(src, /outState\.putString\(STATE_TRUSTED_WEB_URL,\s*trusted\)/);
    assert.match(src, /savedInstanceState\s*==\s*null\s*&&\s*getIntent\(\)\s*!=\s*null/);
    assert.match(src, /resolveTrustedTargetUrl\(savedInstanceState\.getString\(STATE_TRUSTED_WEB_URL\)\)/);
  });

  it('guards camera fallback against empty 0-byte files and parses ClipData in file chooser results', () => {
    const src = loadMainActivitySource();
    assert.match(src, /camFile\.exists\(\)\s*&&\s*camFile\.length\(\)\s*>\s*0L/);
    assert.match(src, /private Uri\[\] parseFileChooserResult\(int resultCode, @NonNull Intent data\)/);
    assert.match(src, /data\.getClipData\(\)/);
    assert.match(src, /req\.setTitle\(fileName\);/);
  });

  it('sanitizes traversal, control characters, dotfiles, and overlong filenames while keeping extensions', () => {
    const sanitize = compileSanitizeFileNameFromJava(loadMainActivitySource());

    assert.equal(sanitize(null), 'krug_file');
    assert.equal(sanitize(''), 'krug_file');
    assert.equal(sanitize('   '), 'krug_file');
    assert.equal(sanitize('..'), 'krug_file');
    assert.equal(sanitize('...'), 'krug_file');
    assert.equal(sanitize('.hidden'), 'hidden');
    assert.equal(sanitize('a/b\\c:d*e?f"g<h>i|j.pdf'), 'a_b_c_d_e_f_g_h_i_j.pdf');
    assert.equal(sanitize('report\u0000\r\n.txt'), 'report.txt');
    assert.equal(sanitize('Фото 2026.jpg'), 'Фото 2026.jpg');

    const longName = 'a'.repeat(240) + '.docx';
    const sanitizedLong = sanitize(longName);
    assert.equal(sanitizedLong.length, 180);
    assert.ok(sanitizedLong.endsWith('.docx'));
  });

  it('hardens biometric clock handling, WebView alpha recovery, graceful file executor shutdown, and notification notify()', () => {
    const mainSrc = loadMainActivitySource();
    assert.match(mainSrc, /else if \(webView != null && webView\.getAlpha\(\) < 1f\)\s*\{\s*webView\.setAlpha\(1f\);/);
    assert.match(mainSrc, /fileIoExecutor\.shutdown\(\);/);
    assert.doesNotMatch(mainSrc, /fileIoExecutor\.shutdownNow\(\);/);
    assert.match(mainSrc, /fileIoExecutor\.isShutdown\(\)/);

    const bioSrc = fs.readFileSync(
      path.resolve('android/app/src/main/java/com/krug/chat/BiometricLockHelper.java'),
      'utf8'
    );
    assert.match(bioSrc, /now < lastBg \|\| \(now - lastBg\) >= LOCK_GRACE_PERIOD_MS/);

    const fcmSrc = fs.readFileSync(
      path.resolve('android/app/src/main/java/com/krug/chat/KrugFcmHelper.java'),
      'utf8'
    );
    assert.match(fcmSrc, /catch \(SecurityException ignored\)/);
  });
});
