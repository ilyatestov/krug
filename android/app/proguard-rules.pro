# Preserve annotations and WebView JavascriptInterface bridge under R8 full mode
-keepattributes *Annotation*,Signature,InnerClasses,EnclosingMethod
-keep class com.krug.chat.MainActivity$KrugAndroidBridge {
    @android.webkit.JavascriptInterface <methods>;
}
-keep class com.krug.chat.DraftSyncWorker {
    public <init>(android.content.Context, androidx.work.WorkerParameters);
}
-dontwarn com.google.firebase.**
