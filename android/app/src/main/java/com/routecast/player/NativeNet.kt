package com.routecast.player

import android.content.Context
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest

/**
 * Fetches the player's files with Android's own networking and hands them to the web engine.
 * Some TVs ship a web engine whose own networking never answers; this goes around it.
 * Pages, scripts and fonts are also kept on the TV, so the player still opens with no signal.
 */
class NativeNet(context: Context, private val origin: String) {
    private val dir = File(context.filesDir, "rcweb").apply { mkdirs() }

    /**
     * A snippet put into the player page so its POST requests go through Android's networking.
     * With all = true its GET requests to the API do too (for TVs whose web engine cannot fetch anything itself).
     */
    private fun shim(all: Boolean): String = """<script>window.__rcAll=""" + (if (all) "true" else "false") + """;(function(){
var f=window.fetch;
function done(res,r){var empty=(r.status===204||r.status===304);res(new Response(empty?null:r.body,{status:r.status,headers:{'Content-Type':'application/json'}}));}
window.fetch=function(u,o){o=o||{};var m=String(o.method||'GET').toUpperCase();var N=window.RoutecastNative;
var abs=String(new URL(u,location.href));
if(N&&m==='POST'&&N.post){return new Promise(function(res,rej){try{var r=JSON.parse(N.post(abs,String(o.body||''),JSON.stringify(o.headers||{})));
if(!r.status){rej(new TypeError('Failed to fetch'));return;}done(res,r);}catch(e){rej(e);}});}
if(N&&window.__rcAll&&m==='GET'&&N.get&&abs.indexOf('/api/')>=0){return new Promise(function(res,rej){try{var r=JSON.parse(N.get(abs,JSON.stringify(o.headers||{})));
if(!r.status){rej(new TypeError('Failed to fetch'));return;}done(res,r);}catch(e){rej(e);}});}
return f.apply(this,arguments);};})();</script>"""

    private fun key(url: String): String =
        MessageDigest.getInstance("SHA-1").digest(url.toByteArray()).joinToString("") { "%02x".format(it) }

    private fun guessType(path: String): String = when (path.substringAfterLast('.', "").lowercase()) {
        "html", "" -> "text/html"
        "js" -> "application/javascript"
        "css" -> "text/css"
        "json", "webmanifest" -> "application/json"
        "png" -> "image/png"
        "jpg", "jpeg" -> "image/jpeg"
        "svg" -> "image/svg+xml"
        "webp" -> "image/webp"
        "ttf" -> "font/ttf"
        "woff2" -> "font/woff2"
        "mp4" -> "video/mp4"
        "mp3" -> "audio/mpeg"
        else -> "application/octet-stream"
    }

    /** Returns null for requests this class does not handle (anything but GET on the player's own site). */
    fun get(request: WebResourceRequest, isMainPage: Boolean): WebResourceResponse? {
        val url = request.url.toString().substringBefore('#')
        if (!request.method.equals("GET", ignoreCase = true) || !url.startsWith(origin)) return null
        val path = request.url.path ?: "/"
        val ranged = request.requestHeaders.keys.any { it.equals("Range", ignoreCase = true) }
        val keep = !path.startsWith("/api/") && !path.startsWith("/media/") && !ranged
        val body = File(dir, key(url) + ".bin")
        val type = File(dir, key(url) + ".type")
        try {
            val c = URL(url).openConnection() as HttpURLConnection
            c.connectTimeout = 15_000
            c.readTimeout = 30_000
            c.instanceFollowRedirects = true
            for ((k, v) in request.requestHeaders) {
                if (!k.equals("Accept-Encoding", ignoreCase = true)) c.setRequestProperty(k, v)
            }
            val code = c.responseCode
            val mime = (c.contentType ?: guessType(path)).substringBefore(';').trim().ifEmpty { guessType(path) }
            val stream = if (code >= 400) (c.errorStream ?: ByteArrayInputStream(ByteArray(0))) else c.inputStream
            val headers = HashMap<String, String>()
            for ((k, v) in c.headerFields) {
                if (k == null || v.isNullOrEmpty()) continue
                val l = k.lowercase()
                if (l == "content-encoding" || l == "transfer-encoding" || l == "content-length" && keep) continue
                headers[k] = v.joinToString(", ")
            }
            headers["Access-Control-Allow-Origin"] = "*"
            val status = if (code in 300..399 || code < 100 || code > 599) 502 else code
            if (!keep) return WebResourceResponse(mime, "utf-8", status, "OK", headers, stream)

            var bytes = stream.use { it.readBytes() }
            if (status == 200) {
                try { body.writeBytes(bytes); type.writeText(mime) } catch (_: Exception) {}
            }
            if (isMainPage && mime == "text/html") bytes = withShim(String(bytes, Charsets.UTF_8), false).toByteArray(Charsets.UTF_8)
            return WebResourceResponse(mime, "utf-8", status, "OK", headers, ByteArrayInputStream(bytes))
        } catch (e: Exception) {
            if (keep && body.exists()) {
                var bytes = body.readBytes()
                val mime = try { type.readText() } catch (_: Exception) { guessType(path) }
                if (isMainPage && mime == "text/html") bytes = withShim(String(bytes, Charsets.UTF_8), false).toByteArray(Charsets.UTF_8)
                return WebResourceResponse(mime, "utf-8", 200, "OK", hashMapOf("Access-Control-Allow-Origin" to "*"), ByteArrayInputStream(bytes))
            }
            lastError = "${e.javaClass.simpleName}: ${e.message}"
            return WebResourceResponse("text/plain", "utf-8", 504, "Offline", HashMap(), ByteArrayInputStream("offline".toByteArray()))
        }
    }

    @Volatile var lastError: String? = null

    private fun withShim(s: String, all: Boolean): String {
        val i = s.indexOf("<head>", ignoreCase = true)
        return if (i >= 0) s.substring(0, i + 6) + shim(all) + s.substring(i + 6) else shim(all) + s
    }

    private fun text(url: String): String {
        val c = URL(url).openConnection() as HttpURLConnection
        c.connectTimeout = 15_000
        c.readTimeout = 30_000
        if (c.responseCode != 200) throw java.io.IOException("HTTP ${c.responseCode} for $url")
        return c.inputStream.use { String(it.readBytes(), Charsets.UTF_8) }
    }

    /**
     * The whole player page as one piece of text: its style sheet and script are put inside it,
     * so the web engine has nothing to fetch to show it. Kept on the TV for starts without signal.
     */
    fun wholePage(pageUrl: String): String {
        val saved = File(dir, "whole-page.html")
        return try {
            var html = text(pageUrl)
            val css = text(pageUrl + "player.css")
            val js = text(pageUrl + "player.js")
            html = html.replace(Regex("""<link[^>]*href="player\.css"[^>]*>"""), Regex.escapeReplacement("<style>$css</style>"))
            html = html.replace(Regex("""<script[^>]*src="player\.js"[^>]*>\s*</script>"""), Regex.escapeReplacement("<script>" + js.replace("</script", "<\\/script") + "</script>"))
            html = withShim(html, true)
            try { saved.writeText(html) } catch (_: Exception) {}
            html
        } catch (e: Exception) {
            if (saved.exists()) saved.readText() else throw e
        }
    }

    /** GET for the player page when the web engine cannot fetch. Returns {"status":200,"body":"…"}. */
    fun getText(url: String, headersJson: String): String {
        val out = JSONObject()
        if (!url.startsWith(origin)) return out.put("status", 0).put("body", "").toString()
        try {
            val c = URL(url).openConnection() as HttpURLConnection
            c.connectTimeout = 10_000
            c.readTimeout = 15_000
            val h = JSONObject(headersJson.ifEmpty { "{}" })
            for (k in h.keys()) c.setRequestProperty(k, h.optString(k))
            val code = c.responseCode
            val t = (if (code >= 400) c.errorStream else c.inputStream)?.use { String(it.readBytes(), Charsets.UTF_8) } ?: ""
            out.put("status", code).put("body", t)
        } catch (e: Exception) {
            out.put("status", 0).put("body", "")
        }
        return out.toString()
    }

    /** POST for the player page. Returns {"status":200,"body":"…"}; status 0 means it could not connect. */
    fun post(url: String, bodyText: String, headersJson: String): String {
        val out = JSONObject()
        if (!url.startsWith(origin)) return out.put("status", 0).put("body", "").toString()
        try {
            val c = URL(url).openConnection() as HttpURLConnection
            c.connectTimeout = 10_000
            c.readTimeout = 15_000
            c.requestMethod = "POST"
            c.doOutput = true
            val h = JSONObject(headersJson.ifEmpty { "{}" })
            for (k in h.keys()) c.setRequestProperty(k, h.optString(k))
            c.outputStream.use { it.write(bodyText.toByteArray(Charsets.UTF_8)) }
            val code = c.responseCode
            val text = (if (code >= 400) c.errorStream else c.inputStream)?.use { String(it.readBytes(), Charsets.UTF_8) } ?: ""
            out.put("status", code).put("body", text)
        } catch (e: Exception) {
            out.put("status", 0).put("body", "")
        }
        return out.toString()
    }
}
