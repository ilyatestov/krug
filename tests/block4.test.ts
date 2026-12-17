import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

function readPngDimensions(filePath: string): { width: number; height: number } {
  const buf = fs.readFileSync(filePath);
  const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.ok(buf.subarray(0, 8).equals(pngSig), `Invalid PNG signature: ${filePath}`);
  assert.equal(buf.subarray(12, 16).toString('ascii'), 'IHDR', `Missing IHDR: ${filePath}`);
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
  };
}

describe('Block 4: Android APK Project, Adaptive Icons, Bridge & GitHub Releases Pipeline', () => {
  const root = path.resolve(import.meta.dirname, '..');
  const androidDir = path.join(root, 'android');
  const resDir = path.join(androidDir, 'app', 'src', 'main', 'res');

  it('provides valid Android Gradle configuration, manifest, resources, and adaptive/legacy icons', () => {
    const expectedFiles = [
      'settings.gradle',
      'build.gradle',
      'gradle.properties',
      'app/build.gradle',
      'app/proguard-rules.pro',
      'app/src/main/AndroidManifest.xml',
      'app/src/main/res/xml/network_security_config.xml',
      'app/src/main/res/values/colors.xml',
      'app/src/main/res/values/strings.xml',
      'app/src/main/res/values/styles.xml',
      'app/src/main/res/mipmap-anydpi-v26/ic_launcher.xml',
      'app/src/main/res/mipmap-anydpi-v26/ic_launcher_round.xml',
      'app/src/main/java/com/krug/chat/MainActivity.java',
    ];
    for (const rel of expectedFiles) {
      assert.ok(fs.existsSync(path.join(androidDir, rel)), `Missing Android file: ${rel}`);
    }

    const expectedSizes: Array<[string, number]> = [
      ['mipmap-mdpi', 48],
      ['mipmap-hdpi', 72],
      ['mipmap-xhdpi', 96],
      ['mipmap-xxhdpi', 144],
      ['mipmap-xxxhdpi', 192],
    ];
    for (const [folder, size] of expectedSizes) {
      assert.deepEqual(readPngDimensions(path.join(resDir, folder, 'ic_launcher.png')), {
        width: size,
        height: size,
      });
      assert.deepEqual(readPngDimensions(path.join(resDir, folder, 'ic_launcher_round.png')), {
        width: size,
        height: size,
      });
    }
    assert.deepEqual(readPngDimensions(path.join(resDir, 'drawable', 'ic_launcher_foreground.png')), {
      width: 432,
      height: 432,
    });
  });

  it('implements MainActivity WebView capabilities and frontend KrugAndroid bridge safely', () => {
    const appGradle = fs.readFileSync(path.join(androidDir, 'app/build.gradle'), 'utf-8');
    assert.ok(appGradle.includes('buildConfig true'));
    assert.ok(appGradle.includes('KRUG_SERVER_URL'));
    assert.ok(appGradle.includes('compileSdk 35'));
    assert.ok(appGradle.includes('buildToolsVersion "35.0.0"'));
    assert.ok(appGradle.includes('applicationId "com.krug.chat"'));
    assert.ok(appGradle.includes('org.jetbrains.kotlin:kotlin-bom:1.8.22'));

    const manifest = fs.readFileSync(path.join(androidDir, 'app/src/main/AndroidManifest.xml'), 'utf-8');
    assert.ok(manifest.includes('android.permission.INTERNET'));
    assert.ok(manifest.includes('android.permission.RECORD_AUDIO'));
    assert.ok(manifest.includes('android.hardware.microphone'));
    assert.ok(manifest.includes('android:usesCleartextTraffic="false"'));
    assert.ok(manifest.includes('android:networkSecurityConfig="@xml/network_security_config"'));
    assert.ok(manifest.includes('android.intent.action.MAIN'));

    const netSecXml = fs.readFileSync(path.join(resDir, 'xml/network_security_config.xml'), 'utf-8');
    assert.ok(netSecXml.includes('cleartextTrafficPermitted="false"'));
    assert.ok(netSecXml.includes('<domain includeSubdomains="false">localhost</domain>'));

    const javaSrc = fs.readFileSync(
      path.join(androidDir, 'app/src/main/java/com/krug/chat/MainActivity.java'),
      'utf-8'
    );
    assert.ok(javaSrc.includes('setJavaScriptEnabled(true)'));
    assert.ok(javaSrc.includes('setDomStorageEnabled(true)'));
    assert.ok(javaSrc.includes('MIXED_CONTENT_NEVER_ALLOW'));
    assert.ok(javaSrc.includes('CookieManager.getInstance()'));
    assert.ok(javaSrc.includes('onShowFileChooser'));
    assert.ok(javaSrc.includes('onPermissionRequest'));
    assert.ok(javaSrc.includes('isTrustedServerOrigin'));
    assert.ok(javaSrc.includes('isBridgeOriginTrusted'));
    assert.ok(javaSrc.includes('openExternalUri'));
    assert.ok(javaSrc.includes('Manifest.permission.RECORD_AUDIO'));
    assert.ok(javaSrc.includes('Manifest.permission.WRITE_EXTERNAL_STORAGE'));
    assert.ok(javaSrc.includes('Base64InputStream'));
    assert.ok(!javaSrc.includes('handler.proceed()'), 'SSL error handler must never bypass certificate checks');
    assert.ok(javaSrc.includes('handler.cancel()'));
    assert.ok(javaSrc.includes('addJavascriptInterface(new KrugAndroidBridge(), "KrugAndroid")'));
    assert.ok(javaSrc.includes('saveBase64File'));
    assert.ok(javaSrc.includes('openServerSettings'));
    assert.ok(javaSrc.includes('TextUtils.htmlEncode'));

    const appJs = fs.readFileSync(path.join(root, 'frontend/app.js'), 'utf-8');
    assert.ok(appJs.includes('window.KrugAndroid'));
    assert.ok(appJs.includes('saveBase64File'));
    assert.ok(appJs.includes('openServerSettings'));
  });

  it('configures free GitHub Actions APK release workflow and ignores keystores/build artifacts', () => {
    const wfPath = path.join(root, '.github/workflows/release-apk.yml');
    assert.ok(fs.existsSync(wfPath));
    const wf = fs.readFileSync(wfPath, 'utf-8');
    assert.ok(wf.includes("tags:"));
    assert.ok(wf.includes("'v*'"));
    assert.match(wf, /actions\/setup-java@v\d+/);
    assert.ok(wf.includes('ANDROID_HOME'));
    assert.ok(wf.includes('sdkmanager'));
    assert.ok(wf.includes('android/local.properties'));
    assert.ok(wf.includes('platforms/android-35/android.jar'));
    assert.ok(wf.includes('build-tools/35.0.0/aapt2'));
    assert.ok(wf.includes('jarsigner'));
    assert.ok(wf.includes('GITHUB_STEP_SUMMARY'));
    assert.ok(wf.includes('clean_gradle_cache'));
    assert.match(wf, /gradle\/actions\/setup-gradle@v\d+/);
    assert.ok(wf.includes('assembleDebug assembleRelease'));
    assert.ok(wf.includes('krug-android-apk-build-log'));
    assert.ok(wf.includes('softprops/action-gh-release@v2'));
    assert.ok(wf.includes('ANDROID_KEYSTORE_BASE64'));

    const proguard = fs.readFileSync(path.join(androidDir, 'app/proguard-rules.pro'), 'utf-8');
    assert.ok(proguard.includes('-keepattributes *Annotation*'));
    assert.ok(proguard.includes('com.krug.chat.MainActivity$KrugAndroidBridge'));

    const manifestXml = fs.readFileSync(path.join(androidDir, 'app/src/main/AndroidManifest.xml'), 'utf-8');
    const colorsXml = fs.readFileSync(path.join(resDir, 'values/colors.xml'), 'utf-8');
    const stringsXml = fs.readFileSync(path.join(resDir, 'values/strings.xml'), 'utf-8');
    const stylesXml = fs.readFileSync(path.join(resDir, 'values/styles.xml'), 'utf-8');
    assert.ok(manifestXml.includes('@style/Theme.Krug'));
    assert.ok(stylesXml.includes('Theme.Krug'));
    assert.ok(colorsXml.includes('ic_launcher_background'));
    assert.ok(stringsXml.includes('app_name'));

    const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf-8');
    assert.ok(readme.includes('release-apk.yml/badge.svg'));

    const gitignore = fs.readFileSync(path.join(root, '.gitignore'), 'utf-8');
    assert.ok(gitignore.includes('*.keystore'));
    assert.ok(gitignore.includes('*.jks'));
    assert.ok(gitignore.includes('android/app/build/'));
    assert.ok(gitignore.includes('android/.gradle/'));
    assert.ok(gitignore.includes('android/local.properties'));
    assert.ok(gitignore.includes('bun.lock'));
  });
});
