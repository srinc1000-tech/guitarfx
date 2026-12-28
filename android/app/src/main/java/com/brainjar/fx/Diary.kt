package com.brainjar.fx

import android.app.Activity
import android.app.ActivityManager
import android.app.ApplicationExitInfo
import android.os.Build
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/** Remembers why the app or its sound stopped, so a problem can be named instead of guessed at. Stays on the device. */
class Diary(private val act: Activity) {
    private val prefs = act.getSharedPreferences("diary", Activity.MODE_PRIVATE)
    /** set when the app closed by itself last time; shown once */
    @Volatile var lastClose = ""
    private fun whenText(t: Long) = SimpleDateFormat("MMM d, h:mm a", Locale.US).format(Date(t))

    @Synchronized fun note(text: String, t: Long = System.currentTimeMillis(), detail: String = "") {
        val a = try { JSONArray(prefs.getString("log", "[]")) } catch (e: Exception) { JSONArray() }
        a.put(JSONObject().put("at", t).put("when", whenText(t)).put("text", text).put("detail", detail.take(3000)))
        while (a.length() > 25) a.remove(0)
        prefs.edit().putString("log", a.toString()).commit()   // at once: the app may be about to end
        Log.w("BrainJarFX", "diary: $text")
    }
    /** the app went off the screen while it was in use: another app, Home, or the screen turned off. One line, updated each time. */
    fun left(screenOn: Boolean) = note(if (screenOn) "Loboto-Tone went to the background (Home, or another app came up)" else "The phone's screen turned off")
    fun json(): String = prefs.getString("log", "[]") ?: "[]"

    fun start() {
        val before = Thread.getDefaultUncaughtExceptionHandler()
        Thread.setDefaultUncaughtExceptionHandler { th, e ->
            try { prefs.edit().putString("java", Log.getStackTraceString(e).take(3000)).commit() } catch (x: Exception) { /* ending anyway */ }
            before?.uncaughtException(th, e)
        }
        if (Build.VERSION.SDK_INT >= 30) try { exits() } catch (e: Exception) { Log.w("BrainJarFX", "diary", e) }
    }

    @androidx.annotation.RequiresApi(30)
    private fun exits() {
        val seen = prefs.getLong("seen", 0L)
        val list = (act.getSystemService(Activity.ACTIVITY_SERVICE) as ActivityManager).getHistoricalProcessExitReasons(null, 0, 12)
            .filter { it.timestamp > seen && it.processName == act.packageName }.sortedBy { it.timestamp }
        if (list.isEmpty()) return
        prefs.edit().putLong("seen", list.last().timestamp).apply()
        val java = prefs.getString("java", "") ?: ""
        prefs.edit().remove("java").apply()
        for (x in list) {
            val used = x.importance <= ActivityManager.RunningAppProcessInfo.IMPORTANCE_VISIBLE   // on screen at the time
            val why = when (x.reason) {
                ApplicationExitInfo.REASON_LOW_MEMORY -> "the phone ran out of memory"
                ApplicationExitInfo.REASON_CRASH -> "an error in the app"
                ApplicationExitInfo.REASON_CRASH_NATIVE -> "an error in the sound engine"
                ApplicationExitInfo.REASON_ANR -> "the app stopped responding"
                ApplicationExitInfo.REASON_EXCESSIVE_RESOURCE_USAGE -> "Android stopped it for using too much power or memory"
                ApplicationExitInfo.REASON_SIGNALED -> "Android stopped it (signal ${x.status})"
                ApplicationExitInfo.REASON_DEPENDENCY_DIED, ApplicationExitInfo.REASON_OTHER -> "Android stopped it"
                ApplicationExitInfo.REASON_PACKAGE_UPDATED -> { note("An update was installed", x.timestamp); continue }
                ApplicationExitInfo.REASON_USER_REQUESTED, ApplicationExitInfo.REASON_USER_STOPPED -> { if (used) note("Closed from the phone's settings or app list", x.timestamp, x.description ?: ""); continue }
                else -> { if (used) note("Loboto-Tone ended (Android reason ${x.reason})", x.timestamp, x.description ?: ""); continue }
            }
            val crash = x.reason in setOf(ApplicationExitInfo.REASON_CRASH, ApplicationExitInfo.REASON_CRASH_NATIVE, ApplicationExitInfo.REASON_ANR)
            if (!used && !crash) continue          // tidied away in the background, which is normal
            val detail = listOf(x.description ?: "", "memory ${x.pss / 1024} MB", if (x.reason == ApplicationExitInfo.REASON_CRASH) java else trace(x)).filter { it.isNotBlank() }.joinToString("\n")
            note("Loboto-Tone closed: $why", x.timestamp, detail)
            if (used) lastClose = why
        }
    }
    /** the readable parts of the system's crash record that say where it happened */
    @androidx.annotation.RequiresApi(30)
    private fun trace(x: ApplicationExitInfo): String = try {
        val b = x.traceInputStream?.use { s -> val o = java.io.ByteArrayOutputStream(); val buf = ByteArray(65536); while (o.size() < 2_000_000) { val n = s.read(buf); if (n < 0) break; o.write(buf, 0, n) }; o.toByteArray() }
        if (b == null) "" else {
            val t = String(b, Charsets.ISO_8859_1)
            if (x.reason == ApplicationExitInfo.REASON_ANR) t.substringAfter("\"main\"", "").lineSequence().take(30).joinToString("\n")
            else Regex("[ -~]{6,}").findAll(t).map { it.value }.filter { Regex("SIG|abort|gfx|oboe|brainjar|nam::|AAudio|\\.so").containsMatchIn(it) }.distinct().take(40).joinToString("\n")
        }
    } catch (e: Exception) { "" }
}
