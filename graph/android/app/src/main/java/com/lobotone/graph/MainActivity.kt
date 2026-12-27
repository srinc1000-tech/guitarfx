package com.lobotone.graph

import android.annotation.SuppressLint
import android.app.Activity
import android.content.pm.ApplicationInfo
import android.graphics.Bitmap
import android.os.Bundle
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.JavascriptInterface
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.webkit.WebViewAssetLoader

/** Full screen, screen on, and the player page (graph/index.html, bundled in the app). */
class MainActivity : Activity() {
    private lateinit var web: WebView
    private lateinit var updater: Updater
    private val prefs by lazy { getSharedPreferences("ui", MODE_PRIVATE) }

    private fun brightness() {
        val lp = window.attributes
        lp.screenBrightness = if (prefs.getBoolean("bright", true)) WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_FULL else WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_NONE
        window.attributes = lp
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        brightness(); hideBars()
        if (applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE != 0) WebView.setWebContentsDebuggingEnabled(true)
        val loader = WebViewAssetLoader.Builder().addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this)).build()
        web = WebView(this)
        web.setBackgroundColor(0xFF000000.toInt())
        web.settings.javaScriptEnabled = true
        web.settings.domStorageEnabled = true
        web.settings.mediaPlaybackRequiresUserGesture = false
        web.settings.textZoom = 100
        web.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? = loader.shouldInterceptRequest(request.url)
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) = request.url.host != "appassets.androidplatform.net"
            // it may run for days: if Android ends the page's process to save memory, start over instead of closing
            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                (view.parent as? ViewGroup)?.removeView(view); view.destroy(); recreate(); return true
            }
        }
        web.webChromeClient = object : WebChromeClient() {
            // instead of Android's grey play-button picture while a video opens
            private val none = Bitmap.createBitmap(1, 1, Bitmap.Config.ARGB_8888)
            override fun getDefaultVideoPoster(): Bitmap = none
        }
        updater = Updater(this) { o -> web.post { web.evaluateJavascript("window.onUpdate && window.onUpdate($o)", null) } }
        web.addJavascriptInterface(Bridge(), "GraphApp")
        setContentView(web)
        web.loadUrl("https://appassets.androidplatform.net/assets/www/index.html")
    }

    private fun hideBars() {
        WindowCompat.setDecorFitsSystemWindows(window, false)
        WindowInsetsControllerCompat(window, window.decorView).apply {
            hide(WindowInsetsCompat.Type.systemBars())
            systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        }
    }
    override fun onWindowFocusChanged(hasFocus: Boolean) { super.onWindowFocusChanged(hasFocus); if (hasFocus) hideBars() }
    override fun onStart() { super.onStart(); web.onResume(); updater.started() }
    override fun onStop() { super.onStop(); web.onPause(); updater.stopped() }

    inner class Bridge {
        @JavascriptInterface fun bright() = prefs.getBoolean("bright", true)
        @JavascriptInterface fun setBright(on: Boolean) { prefs.edit().putBoolean("bright", on).apply(); runOnUiThread { brightness() } }
        @JavascriptInterface fun updState(): String = updater.state()
        @JavascriptInterface fun updInstall() { runOnUiThread { updater.install() } }
    }
}
