package com.brainjar.fx

import android.app.Activity
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.net.ConnectivityManager
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.util.Log
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.concurrent.Executors

/**
 * Keeps the website version of the app up to date by itself. When the app opens it asks GitHub for the newest release,
 * downloads it on Wi-Fi, checks it, and hands it to Android's installer once the app has been left. Android only accepts
 * an update signed with the same key, and from Android 12 on it doesn't ask again once the user has allowed this app to
 * install updates.
 */
class Updater(private val act: Activity, private val emit: (String) -> Unit) {
    companion object {
        private const val TAG = "BrainJarFX"
        private const val LATEST = "https://api.github.com/repos/srinc1000-tech/guitarfx/releases/latest"
        private const val FILES = "https://github.com/srinc1000-tech/guitarfx/releases/download/"
        private const val EVERY_MS = 15 * 60 * 1000L
        @Volatile var current: Updater? = null
    }
    private val prefs = act.getSharedPreferences("update", Context.MODE_PRIVATE)
    private val work = Executors.newSingleThreadExecutor()
    private val main = Handler(Looper.getMainLooper())
    private val installer get() = act.packageManager.packageInstaller
    private val dir = File(act.cacheDir, "update")
    @Suppress("DEPRECATION")
    private val mine: Long = act.packageManager.getPackageInfo(act.packageName, 0).longVersionCode

    @Volatile private var status = "idle"     // idle, checking, downloading, wifi, ready, installing, latest, error
    @Volatile private var build = 0L          // the newest build found
    @Volatile private var percent = 0
    @Volatile private var ready: File? = null
    @Volatile private var session = 0         // prepared for the installer, waiting for the go-ahead
    @Volatile private var safe = true         // the page says nothing would be lost
    @Volatile private var visible = false
    @Volatile private var checked = 0L
    @Volatile private var busy = false
    @Volatile private var justUpdated = prefs.getLong("ran", 0L).let { it in 1 until mine }
    private var asking = false                // the user is on Android's permission screen
    private var auto = prefs.getBoolean("auto", true)

    init {
        current = this
        prefs.edit().putLong("ran", mine).apply()
        work.execute {
            try { installer.mySessions.forEach { installer.abandonSession(it.sessionId) } } catch (e: Exception) { Log.w(TAG, "update: old sessions", e) }
            dir.listFiles()?.forEach { f -> if ((f.name.removeSuffix(".apk").toLongOrNull() ?: 0) <= mine) f.delete() }
        }
    }
    private fun allowed() = act.packageManager.canRequestPackageInstalls()
    fun state(): String = JSONObject().put("status", status).put("mine", mine).put("build", build).put("percent", percent)
        .put("auto", auto).put("allowed", allowed()).put("silent", Build.VERSION.SDK_INT >= 31).put("updated", justUpdated).toString().also { justUpdated = false }
    private fun set(s: String) { status = s; emit(state()) }

    fun setAuto(on: Boolean) { auto = on; prefs.edit().putBoolean("auto", on).apply(); emit(state()); if (on) work.execute { look(false) } }
    fun setSafe(s: Boolean) { safe = s }
    fun check() { work.execute { look(true) } }
    fun started() {
        visible = true; main.removeCallbacks(quietInstall)
        if (status == "installing") status = if (ready != null) "ready" else "idle"
        emit(state())   // the install permission may just have been given
        if (asking) { asking = false; if (allowed()) { install(); return } }
        if (auto && System.currentTimeMillis() - checked > EVERY_MS) work.execute { look(false) }
    }
    /** The app was left: install now, unless that would lose something. A few seconds' grace for quick switches. */
    fun stopped() { visible = false; main.postDelayed(quietInstall, 4000) }
    private val quietInstall = Runnable {
        if (visible || asking || !auto || !safe || status != "ready" || Build.VERSION.SDK_INT < 31 || !allowed()) return@Runnable
        work.execute { commit() }
    }

    private fun wifi(): Boolean = !(act.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager).isActiveNetworkMetered

    private fun look(asked: Boolean) {
        if (busy || status == "installing") return
        busy = true
        val had = ready
        try {
            if (had == null) set("checking")
            val c = URL(LATEST).openConnection() as HttpURLConnection
            c.connectTimeout = 15000; c.readTimeout = 15000
            c.setRequestProperty("Accept", "application/vnd.github+json"); c.setRequestProperty("User-Agent", "Loboto-Tone")
            val r = try { if (c.responseCode != 200) throw Exception("HTTP ${c.responseCode}"); JSONObject(c.inputStream.bufferedReader().readText()) } finally { c.disconnect() }
            checked = System.currentTimeMillis()
            val n = r.getString("tag_name").removePrefix("build-").toLongOrNull() ?: 0
            val list = r.getJSONArray("assets")
            val apk = (0 until list.length()).map { list.getJSONObject(it) }.firstOrNull { it.getString("name") == "Lobotone.apk" }
            if (n <= mine || apk == null) { set(if (had != null) "ready" else "latest"); return }
            if (had != null && build == n) { set("ready"); return }
            build = n
            if (!asked && !wifi()) { set(if (had != null) "ready" else "wifi"); return }
            val f = File(dir, "$n.apk")
            if (!(f.exists() && good(f, n, apk))) { download(apk.getString("browser_download_url"), f, apk.getLong("size")); if (!good(f, n, apk)) { f.delete(); throw Exception("the download is damaged") } }
            ready = f
            prepare(f)
            set("ready")
        } catch (e: Exception) {
            Log.w(TAG, "update: $e"); if (had != null && had.exists()) set("ready") else set("error")
        } finally { busy = false }
    }

    private fun download(url: String, f: File, size: Long) {
        if (!url.startsWith(FILES)) throw Exception("unexpected address")
        dir.mkdirs(); dir.listFiles()?.forEach { it.delete() }
        percent = 0; set("downloading")
        val part = File(dir, f.name + ".part")
        val c = URL(url).openConnection() as HttpURLConnection
        c.connectTimeout = 15000; c.readTimeout = 30000; c.setRequestProperty("User-Agent", "Loboto-Tone")
        try {
            if (c.responseCode != 200) throw Exception("HTTP ${c.responseCode}")
            c.inputStream.use { i -> part.outputStream().use { o ->
                val buf = ByteArray(65536); var got = 0L
                while (true) {
                    val k = i.read(buf); if (k < 0) break
                    o.write(buf, 0, k); got += k
                    if (got > size) throw Exception("too long")
                    val p = (got * 100 / size).toInt(); if (p >= percent + 5) { percent = p; emit(state()) }
                }
            } }
        } finally { c.disconnect() }
        if (!part.renameTo(f)) throw Exception("could not save")
    }

    private fun good(f: File, n: Long, apk: JSONObject): Boolean {
        if (f.length() != apk.getLong("size")) return false
        val want = apk.optString("digest")
        if (want.startsWith("sha256:")) {
            val md = MessageDigest.getInstance("SHA-256")
            f.inputStream().use { i -> val b = ByteArray(65536); while (true) { val k = i.read(b); if (k < 0) break; md.update(b, 0, k) } }
            if (md.digest().joinToString("") { "%02x".format(it) } != want.removePrefix("sha256:")) return false
        }
        val p = act.packageManager.getPackageArchiveInfo(f.path, 0) ?: return false
        return p.packageName == act.packageName && p.longVersionCode == n && n > mine
    }

    /** Copies the update into an install session ahead of time, so that leaving the app only has to say go. */
    private fun prepare(f: File) {
        if (session != 0) try { installer.abandonSession(session) } catch (e: Exception) {}
        session = 0
        val p = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL)
        p.setAppPackageName(act.packageName); p.setSize(f.length())
        if (Build.VERSION.SDK_INT >= 31) p.setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED)
        val id = installer.createSession(p)
        installer.openSession(id).use { s -> s.openWrite("app", 0, f.length()).use { o -> f.inputStream().use { it.copyTo(o, 65536) }; s.fsync(o) } }
        session = id
    }

    private fun commit() {
        try {
            val f = ready ?: return
            if (session == 0) prepare(f)
            set("installing")
            val done = PendingIntent.getBroadcast(act, session, Intent(act, UpdateReceiver::class.java).setPackage(act.packageName),
                PendingIntent.FLAG_UPDATE_CURRENT or (if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0))
            installer.openSession(session).use { it.commit(done.intentSender) }
        } catch (e: Exception) { Log.w(TAG, "update: install", e); session = 0; set("ready") }
    }

    /** The Update button: asks for the one-time permission first if it is missing. */
    fun install() {
        if (!allowed()) {
            asking = true
            try { act.startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + act.packageName))) } catch (e: Exception) { asking = false; Log.w(TAG, "update: settings", e) }
            return
        }
        if (status == "ready") work.execute { commit() } else check()
    }

    /** What Android's installer says. After a successful update this app has already been closed. */
    fun result(i: Intent) {
        val st = i.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)
        Log.i(TAG, "update: installer status $st ${i.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE) ?: ""}")
        if (st == PackageInstaller.STATUS_SUCCESS) return
        if (st == PackageInstaller.STATUS_PENDING_USER_ACTION && visible) {
            @Suppress("DEPRECATION") val ask = i.getParcelableExtra<Intent>(Intent.EXTRA_INTENT)
            if (ask != null) try { act.startActivity(ask); return } catch (e: Exception) { Log.w(TAG, "update: ask", e) }
        }
        if (session != 0) try { installer.abandonSession(session) } catch (e: Exception) {}
        session = 0   // a used session can't be used again; the file is still here
        set(if (ready != null) "ready" else "error")
    }
}

class UpdateReceiver : BroadcastReceiver() {
    override fun onReceive(c: Context, i: Intent) { Updater.current?.result(i) }
}
