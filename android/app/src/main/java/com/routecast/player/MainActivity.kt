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
import org.mozilla.geckoview.GeckoResult
import org.mozilla.geckoview.GeckoRuntime
import org.mozilla.geckoview.GeckoSession
import org.mozilla.geckoview.GeckoView
import org.mozilla.geckoview.WebRequestError

/**
 * Full-screen kiosk that runs the Routecast web player.
 * The web player does the screen, ads and stop logic (bus position comes from the server);
 * this shell adds what a browser can't: open on power-up, spoken announcements, and auto-recovery.
 */
class MainActivity : Activity() {

    private lateinit var web: WebView
    private lateinit var announcer: Announcer
    private lateinit var status: TextView
    private lateinit var net: NativeNet
    private lateinit var root: FrameLayout
    private var gecko: GeckoSession? = null
    private val lines = ArrayList<String>()
    private var failed = false
    private var finished = false
    private var progress = 0
    private var phase = "test"      // "test": checking the web engine draws at all; "player": opening the player
    private var engineOk = false
    private var asked = 0
    private var handedOver = false
    private var startedAt = 0L
    private val main = Handler(Looper.getMainLooper())

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)

        net = NativeNet(this, "https://app.routecast.in/")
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
        root = FrameLayout(this)
        root.addView(web, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT))
        root.addView(status, FrameLayout.LayoutParams(FrameLayout.LayoutParams.WRAP_CONTENT, FrameLayout.LayoutParams.WRAP_CONTENT, Gravity.TOP or Gravity.START))
        setContentView(root)
        hideSystemBars()
        say("Routecast player ${BuildConfig.VERSION_NAME}  ·  Android ${Build.VERSION.RELEASE}")
        say("Web engine: " + webEngine())
        say("Internet: " + if (online()) "connected" else "NOT CONNECTED. Connect the TV to Wi-Fi.")
        say("TV clock: " + java.text.SimpleDateFormat("d MMM yyyy HH:mm", java.util.Locale.US).format(java.util.Date()) + "  (must be right)")
        say("Open by itself after power-on: " + if (powerUpAllowed()) "allowed" else "NOT ALLOWED YET. TV Settings > Apps > Special app access > Display over other apps > allow Routecast.")
        directCheck()

        with(web.settings) {
            javaScriptEnabled = true
            domStorageEnabled = true
            mediaPlaybackRequiresUserGesture = false
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) safeBrowsingEnabled = false
            cacheMode = WebSettings.LOAD_DEFAULT
            loadWithOverviewMode = true
            useWideViewPort = true
            userAgentString = "$userAgentString RoutecastPlayer/${BuildConfig.VERSION_NAME}"
        }
        web.addJavascriptInterface(Bridge(), "RoutecastNative")
        web.webChromeClient = object : WebChromeClient() {
            override fun onProgressChanged(view: WebView?, newProgress: Int) { progress = newProgress }

            override fun onConsoleMessage(m: ConsoleMessage): Boolean {
                if (m.messageLevel() == ConsoleMessage.MessageLevel.ERROR) {
                    fail("Page error: ${m.message()} (${m.sourceId().substringAfterLast('/')}:${m.lineNumber()})", retry = false)
                }
                return true
            }
        }
        // The service worker's own requests go the same way.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            try {
                android.webkit.ServiceWorkerController.getInstance().setServiceWorkerClient(object : android.webkit.ServiceWorkerClient() {
                    override fun shouldInterceptRequest(request: WebResourceRequest): android.webkit.WebResourceResponse? = net.get(request, false)
                })
            } catch (_: Exception) {}
        }
        web.webViewClient = object : WebViewClient() {
            // Fetch the player's files with Android's networking (this TV's web engine never gets an answer by itself).
            override fun shouldInterceptRequest(view: WebView?, request: WebResourceRequest): android.webkit.WebResourceResponse? {
                if (phase != "player") return null
                asked += 1
                if (asked == 1) main.post { say("The web engine asked for its first file. Handing files over.") }
                val r = net.get(request, request.isForMainFrame)
                if (request.isForMainFrame && r != null && r.statusCode == 504) {
                    main.post { fail("Could not reach the server: ${net.lastError}. Trying again in 15 s.") }
                }
                return r
            }

            override fun onPageStarted(view: WebView?, url: String?, favicon: android.graphics.Bitmap?) { failed = false; finished = false }

            override fun onReceivedHttpError(view: WebView?, request: WebResourceRequest?, response: android.webkit.WebResourceResponse?) {
                if (request?.isForMainFrame == true) fail("The server answered ${response?.statusCode} for the player page. Trying again in 15 s.")
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                if (failed || phase != "player") return
                finished = true
                say("Page loaded in ${(System.currentTimeMillis() - startedAt) / 1000} s.")
                main.postDelayed({ if (!failed) status.visibility = View.GONE }, 6_000)
            }

            override fun onReceivedError(view: WebView?, request: WebResourceRequest?, error: WebResourceError?) {
                // Main page failed (no signal and nothing cached yet): try again shortly.
                if (request?.isForMainFrame == true && phase == "player") fail("Could not open the player: ${error?.description} (${error?.errorCode}). Trying again in 15 s.")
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
        // First a tiny built-in page, to learn whether this TV's web engine can draw anything at all.
        web.loadDataWithBaseURL(null, "<html><body style='background:#0B1530'><script>RoutecastNative.hello()</script></body></html>", "text/html", "utf-8", null)
        main.postDelayed({ if (phase == "test") { say("The TV's web engine cannot run pages (no answer in 8 s)."); startOwnEngine() } }, 8_000)
        web.requestFocus()
        askToOpenOnPowerUp()
    }

    private fun say(line: String) {
        lines.add(line)
        while (lines.size > 12) lines.removeAt(0)
        status.text = lines.joinToString("\n")
        status.visibility = View.VISIBLE
    }

    private fun openPlayer() {
        if (phase == "player") return
        phase = "player"
        say("Opening ${BuildConfig.PLAYER_URL}")
        startedAt = System.currentTimeMillis()
        web.loadUrl(BuildConfig.PLAYER_URL)
        main.postDelayed(watchdog, 20_000)
    }

    /** This TV's web engine is broken: run the player in the engine packed inside the app (GeckoView). */
    private fun startOwnEngine() {
        if (phase == "own") return
        phase = "own"
        say("Starting the app's own web engine. The first start can take up to a minute.")
        try {
            val runtime = ownRuntime ?: GeckoRuntime.create(applicationContext).also { ownRuntime = it }
            val session = GeckoSession()
            session.progressDelegate = object : GeckoSession.ProgressDelegate {
                override fun onPageStop(session: GeckoSession, success: Boolean) {
                    if (success) {
                        finished = true
                        failed = false
                        say("Page loaded in ${(System.currentTimeMillis() - startedAt) / 1000} s.")
                        main.postDelayed({ if (!failed) status.visibility = View.GONE }, 6_000)
                    }
                }
            }
            session.navigationDelegate = object : GeckoSession.NavigationDelegate {
                override fun onLoadError(session: GeckoSession, uri: String?, error: WebRequestError): GeckoResult<String>? {
                    failed = true
                    say("Could not open the player (error ${error.category}/${error.code}). Trying again in 15 s.")
                    main.postDelayed({ if (!isFinishing) { startedAt = System.currentTimeMillis(); session.loadUri(BuildConfig.PLAYER_URL) } }, 15_000)
                    return null
                }
            }
            // Let ads with sound start by themselves.
            session.permissionDelegate = object : GeckoSession.PermissionDelegate {
                override fun onContentPermissionRequest(session: GeckoSession, perm: GeckoSession.PermissionDelegate.ContentPermission): GeckoResult<Int>? =
                    GeckoResult.fromValue(GeckoSession.PermissionDelegate.ContentPermission.VALUE_ALLOW)
            }
            // When the TV runs short of memory it can stop the web engine's page, which leaves a blank white screen.
            // Start the page again by itself whenever that happens.
            session.contentDelegate = object : GeckoSession.ContentDelegate {
                override fun onCrash(session: GeckoSession) { restartPage(session, runtime) }
                override fun onKill(session: GeckoSession) { restartPage(session, runtime) }
            }
            session.open(runtime)
            val view = GeckoView(this)
            view.coverUntilFirstPaint(Color.rgb(11, 21, 48))
            view.setSession(session)
            web.stopLoading()
            root.removeView(web)
            root.addView(view, 0, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT))
            view.requestFocus()
            gecko = session
            startedAt = System.currentTimeMillis()
            say("Opening ${BuildConfig.PLAYER_URL}")
            session.loadUri(BuildConfig.PLAYER_URL)
            main.postDelayed(ownWatchdog, 30_000)
        } catch (e: Throwable) {
            say("The app's own web engine did not start: ${e.javaClass.simpleName}: ${e.message}")
        }
    }

    private fun restartPage(session: GeckoSession, runtime: GeckoRuntime) {
        main.postDelayed({
            if (isFinishing) return@postDelayed
            say("The player page stopped. Starting it again.")
            try {
                if (!session.isOpen) session.open(runtime)
                startedAt = System.currentTimeMillis()
                session.loadUri(BuildConfig.PLAYER_URL)
            } catch (e: Throwable) {
                say("Could not restart the page (${e.javaClass.simpleName}). Reopening the app screen.")
                recreate()
            }
        }, 2_000)
    }

    private val ownWatchdog = object : Runnable {
        var rounds = 0
        override fun run() {
            if (finished || isFinishing) return
            rounds += 1
            say("Still opening after ${rounds * 30} s.")
            if (rounds < 6) main.postDelayed(this, 30_000)
        }
    }

    /** Plan B: build the whole page ourselves and give it to the web engine as text, with nothing left for it to fetch. */
    private fun handOver() {
        if (handedOver) return
        handedOver = true
        say("Plan B: giving the web engine the whole page as text.")
        Thread {
            try {
                val html = net.wholePage(BuildConfig.PLAYER_URL)
                main.post {
                    if (isFinishing) return@post
                    web.stopLoading()
                    failed = false
                    startedAt = System.currentTimeMillis()
                    web.loadDataWithBaseURL(BuildConfig.PLAYER_URL, html, "text/html", "utf-8", BuildConfig.PLAYER_URL)
                }
            } catch (e: Exception) {
                main.post { say("Plan B could not fetch the page: ${e.javaClass.simpleName}: ${e.message}") }
            }
        }.start()
    }

    private val retryLoad = Runnable {
        if (handedOver) { handedOver = false; handOver() } else { say("Opening ${BuildConfig.PLAYER_URL}"); web.loadUrl(BuildConfig.PLAYER_URL) }
    }

    private fun fail(line: String, retry: Boolean = true) {
        failed = true
        say(line)
        if (retry) {
            main.removeCallbacks(retryLoad)
            main.postDelayed(retryLoad, 15_000)
        }
    }

    /** Every 20 s until the page is up: say how far the web engine got, and after a minute start over without its cache. */
    private val watchdog = object : Runnable {
        var rounds = 0
        override fun run() {
            if (finished || isFinishing) return
            rounds += 1
            say("Still opening after ${rounds * 20} s. Web engine progress $progress%.")
            say("Files the web engine has asked for so far: $asked.")
            if (rounds == 1) handOver()
            if (rounds < 9) main.postDelayed(this, 20_000)
        }
    }

    /** Reaches the server without the web engine, to tell a network or clock problem from a web-engine problem. */
    private fun directCheck() {
        Thread {
            val t0 = System.currentTimeMillis()
            val line = try {
                val c = java.net.URL("https://app.routecast.in/api/health").openConnection() as java.net.HttpURLConnection
                c.connectTimeout = 15_000; c.readTimeout = 15_000
                val code = c.responseCode
                c.disconnect()
                "Direct check of the server: answered $code in ${System.currentTimeMillis() - t0} ms."
            } catch (e: Exception) {
                "Direct check of the server FAILED: ${e.javaClass.simpleName}: ${e.message}"
            }
            main.post { if (!isFinishing) say(line) }
        }.start()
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

    private fun powerUpAllowed(): Boolean = Build.VERSION.SDK_INT < Build.VERSION_CODES.Q || Settings.canDrawOverlays(this)

    /** On the first three starts without it: open the TV's "Display over other apps" screen, which lets the app open itself after power-on. */
    private fun askToOpenOnPowerUp() {
        if (powerUpAllowed()) return
        val prefs = getSharedPreferences("rc", MODE_PRIVATE)
        val asked = prefs.getInt("asked_power_up", 0)
        if (asked >= 3) return
        prefs.edit().putInt("asked_power_up", asked + 1).apply()
        try {
            startActivity(Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:$packageName")))
        } catch (_: Exception) {
            try {
                startActivity(Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION))
            } catch (_: Exception) {
                // This TV has no such screen; the status panel says where to find it, and the home-app route still works.
            }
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

    // Kiosk: the remote's Back button does nothing. Menu reloads the player.
    override fun onKeyDown(keyCode: Int, event: KeyEvent?): Boolean {
        if (keyCode == KeyEvent.KEYCODE_BACK) return true
        if (keyCode == KeyEvent.KEYCODE_MENU) { gecko?.reload() ?: web.reload(); return true }
        return super.onKeyDown(keyCode, event)
    }

    override fun onDestroy() {
        main.removeCallbacksAndMessages(null)
        announcer.shutdown()
        try { gecko?.close() } catch (_: Exception) {}
        web.destroy()
        super.onDestroy()
    }

    companion object {
        /** One per app process: GeckoView allows a single runtime. */
        private var ownRuntime: GeckoRuntime? = null
    }

    /** Called from the web player as window.RoutecastNative. */
    inner class Bridge {
        @JavascriptInterface fun version(): String = BuildConfig.VERSION_NAME
        @JavascriptInterface fun announce(english: String, malayalam: String) = announcer.say(english, malayalam)
        @JavascriptInterface fun voice(): String = announcer.status()
        @JavascriptInterface fun reload() { main.post { web.reload() } }
        @JavascriptInterface fun get(url: String, headers: String): String = net.getText(url, headers)
        @JavascriptInterface fun hello() {
            main.post { if (phase == "test") { engineOk = true; say("Web engine test page: OK (it can run pages)."); openPlayer() } }
        }
        @JavascriptInterface fun post(url: String, body: String, headers: String): String = net.post(url, body, headers)
    }
}
