# Keep JavascriptInterface methods for KrugAndroid WebView bridge
-keepclassmembers class com.krug.chat.MainActivity$KrugAndroidBridge {
    @android.webkit.JavascriptInterface <methods>;
}
