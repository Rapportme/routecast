package com.routecast.player

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.view.KeyEvent
import android.view.View
import android.view.WindowManager
import android.webkit.JavascriptInterface
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient

/**
 * Full-screen kiosk that runs the Routecast web player.
 * The web player does the screen, ads and stop logic (bus position comes from the server);
 * this shell adds what a browser can't: open on power-up, spoken announcements, and auto-recovery.
 */
class MainActivity : Activity() {

    private lateinit var web: WebView
    private lateinit var announcer: Announcer
    private val main = Handler(Looper.getMainLooper())

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)

        web = WebView(this)
        web.setBackgroundColor(Color.BLACK)
        setContentView(web)
        hideSystemBars()

        with(web.settings) {
            javaScriptEnabled = true
            domStorageEnabled = true
            mediaPlaybackRequiresUserGesture = false
            cacheMode = WebSettings.LOAD_DEFAULT
            loadWithOverviewMode = true
            useWideViewPort = true
            userAgentString = "$userAgentString RoutecastPlayer/${BuildConfig.VERSION_NAME}"
        }
        web.addJavascriptInterface(Bridge(), "RoutecastNative")
        web.webViewClient = object : WebViewClient() {
            override fun onReceivedError(view: WebView?, request: WebResourceRequest?, error: WebResourceError?) {
                // Main page failed (no signal and nothing cached yet): try again shortly.
                if (request?.isForMainFrame == true) main.postDelayed({ web.loadUrl(BuildConfig.PLAYER_URL) }, 15_000)
            }

            override fun onRenderProcessGone(view: WebView?, detail: RenderProcessGoneDetail?): Boolean {
                recreate() // the page crashed: rebuild the screen instead of letting the app die
                return true
            }
        }

        announcer = Announcer(this)
        if (savedInstanceState == null) web.loadUrl(BuildConfig.PLAYER_URL) else web.restoreState(savedInstanceState)
        web.requestFocus()
        askToOpenOnPowerUp()
    }

    /** Once, on first run: ask for "Display over other apps", which lets the app open itself after power-on. */
    private fun askToOpenOnPowerUp() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q || Settings.canDrawOverlays(this)) return
        val prefs = getSharedPreferences("rc", MODE_PRIVATE)
        if (prefs.getBoolean("asked_overlay", false)) return
        prefs.edit().putBoolean("asked_overlay", true).apply()
        try {
            startActivity(Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:$packageName")))
        } catch (_: Exception) {
            // This TV has no such screen; setting Routecast as the home app does the same job.
        }
    }

    @Suppress("DEPRECATION")
    private fun hideSystemBars() {
        window.decorView.systemUiVisibility = (View.SYSTEM_UI_FLAG_FULLSCREEN or View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
            or View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY or View.SYSTEM_UI_FLAG_LAYOUT_STABLE
            or View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN or View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION)
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) hideSystemBars()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        web.saveState(outState)
    }

    // Kiosk: the remote's Back button does nothing. Menu reloads the player.
    override fun onKeyDown(keyCode: Int, event: KeyEvent?): Boolean {
        if (keyCode == KeyEvent.KEYCODE_BACK) return true
        if (keyCode == KeyEvent.KEYCODE_MENU) { web.reload(); return true }
        return super.onKeyDown(keyCode, event)
    }

    override fun onDestroy() {
        announcer.shutdown()
        web.destroy()
        super.onDestroy()
    }

    /** Called from the web player as window.RoutecastNative. */
    inner class Bridge {
        @JavascriptInterface fun version(): String = BuildConfig.VERSION_NAME
        @JavascriptInterface fun announce(english: String, malayalam: String) = announcer.say(english, malayalam)
        @JavascriptInterface fun voice(): String = announcer.status()
        @JavascriptInterface fun reload() { main.post { web.reload() } }
    }
}
