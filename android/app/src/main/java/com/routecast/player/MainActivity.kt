package com.routecast.player

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Intent
import android.graphics.Color
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.http.SslError
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.view.Gravity
import android.view.KeyEvent
import android.view.View
import android.view.WindowManager
import android.webkit.ConsoleMessage
import android.webkit.JavascriptInterface
import android.webkit.RenderProcessGoneDetail
import android.webkit.SslErrorHandler
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.TextView

/**
 * Full-screen kiosk that runs the Routecast web player.
 * The web player does the screen, ads and stop logic (bus position comes from the server);
 * this shell adds what a browser can't: open on power-up, spoken announcements, and auto-recovery.
 */
class MainActivity : Activity() {

    private lateinit var web: WebView
    private lateinit var announcer: Announcer
    private lateinit var status: TextView
    private val lines = ArrayList<String>()
    private var failed = false
    private val main = Handler(Looper.getMainLooper())

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)

        web = WebView(this)
        web.setBackgroundColor(Color.rgb(11, 21, 48))
        // Status panel: says what the app is doing until the player is on screen, and stays up if something fails.
        status = TextView(this).apply {
            setTextColor(Color.WHITE)
            setBackgroundColor(Color.argb(235, 11, 21, 48))
            textSize = 20f
            setPadding(48, 36, 48, 36)
            setLineSpacing(8f, 1f)
        }
        val root = FrameLayout(this)
        root.addView(web, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT))
        root.addView(status, FrameLayout.LayoutParams(FrameLayout.LayoutParams.WRAP_CONTENT, FrameLayout.LayoutParams.WRAP_CONTENT, Gravity.TOP or Gravity.START))
        setContentView(root)
        hideSystemBars()
        say("Routecast player ${BuildConfig.VERSION_NAME}  ·  Android ${Build.VERSION.RELEASE}")
        say("Web engine: " + webEngine())
        say("Internet: " + if (online()) "connected" else "NOT CONNECTED. Connect the TV to Wi-Fi.")
        say("Opening ${BuildConfig.PLAYER_URL}")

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
        web.webChromeClient = object : WebChromeClient() {
            override fun onConsoleMessage(m: ConsoleMessage): Boolean {
                if (m.messageLevel() == ConsoleMessage.MessageLevel.ERROR) {
                    fail("Page error: ${m.message()} (${m.sourceId().substringAfterLast('/')}:${m.lineNumber()})", retry = false)
                }
                return true
            }
        }
        web.webViewClient = object : WebViewClient() {
            override fun onPageStarted(view: WebView?, url: String?, favicon: android.graphics.Bitmap?) { failed = false }

            override fun onPageFinished(view: WebView?, url: String?) {
                if (failed) return
                say("Page loaded.")
                main.postDelayed({ if (!failed) status.visibility = View.GONE }, 6_000)
            }

            override fun onReceivedError(view: WebView?, request: WebResourceRequest?, error: WebResourceError?) {
                // Main page failed (no signal and nothing cached yet): try again shortly.
                if (request?.isForMainFrame == true) fail("Could not open the player: ${error?.description} (${error?.errorCode}). Trying again in 15 s.")
            }

            @SuppressLint("WebViewClientOnReceivedSslError")
            override fun onReceivedSslError(view: WebView?, handler: SslErrorHandler?, error: SslError?) {
                handler?.cancel()
                val why = when (error?.primaryError) {
                    SslError.SSL_DATE_INVALID, SslError.SSL_NOTYETVALID, SslError.SSL_EXPIRED -> "the TV's date and time are wrong. Set them in Settings, or turn on automatic date and time."
                    SslError.SSL_UNTRUSTED -> "this TV does not trust the site's certificate (old system software)."
                    else -> "certificate problem ${error?.primaryError}."
                }
                fail("Secure connection refused: $why Trying again in 15 s.")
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

    private fun say(line: String) {
        lines.add(line)
        while (lines.size > 9) lines.removeAt(0)
        status.text = lines.joinToString("\n")
        status.visibility = View.VISIBLE
    }

    private fun fail(line: String, retry: Boolean = true) {
        failed = true
        say(line)
        if (retry) {
            main.removeCallbacksAndMessages(null)
            main.postDelayed({ say("Opening ${BuildConfig.PLAYER_URL}"); web.loadUrl(BuildConfig.PLAYER_URL) }, 15_000)
        }
    }

    private fun webEngine(): String = try {
        val p = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) WebView.getCurrentWebViewPackage() else null
        if (p != null) "${p.packageName} ${p.versionName}" else "unknown"
    } catch (e: Exception) { "MISSING (${e.javaClass.simpleName})" }

    private fun online(): Boolean = try {
        val cm = getSystemService(CONNECTIVITY_SERVICE) as ConnectivityManager
        val caps = cm.getNetworkCapabilities(cm.activeNetwork)
        caps != null && caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
    } catch (_: Exception) { false }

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
        main.removeCallbacksAndMessages(null)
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
