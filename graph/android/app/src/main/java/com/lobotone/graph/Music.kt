package com.lobotone.graph

import android.app.Activity
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.drawable.Drawable
import android.media.AudioManager
import android.util.Base64
import android.util.Log
import android.view.KeyEvent
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream

/**
 * Music comes from the apps the person already has: this lists and opens them, and works them the way headset buttons do,
 * which needs no account and no permission. The videos are silent and never ask for the sound, so the music isn't interrupted.
 */
class Music(private val act: Activity) {
    private val audio = act.getSystemService(Activity.AUDIO_SERVICE) as AudioManager
    private val known = listOf("com.spotify.music", "com.google.android.apps.youtube.music", "com.amazon.mp3", "com.pandora.android",
        "com.apple.android.music", "com.aspiro.tidal", "com.soundcloud.android")
    // these offer the service too, but aren't somewhere to pick music
    private val not = setOf(act.packageName, "com.android.bluetooth", "com.google.android.bluetooth", "com.google.android.googlequicksearchbox")

    fun apps(): String {
        val pm = act.packageManager
        val found = (pm.queryIntentServices(Intent("android.media.browse.MediaBrowserService"), 0).map { it.serviceInfo.packageName } +
            pm.queryIntentActivities(Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_APP_MUSIC), 0).map { it.activityInfo.packageName }).distinct().sorted()
        val out = JSONArray()
        for (id in (known + found).distinct()) {
            if (id in not || pm.getLaunchIntentForPackage(id) == null) continue
            try {
                val a = pm.getApplicationInfo(id, 0)
                out.put(JSONObject().put("id", id).put("name", pm.getApplicationLabel(a).toString()).put("icon", png(pm.getApplicationIcon(a))))
            } catch (e: Exception) { Log.w("LobotoGraph", "music: $id", e) }
            if (out.length() == 10) break
        }
        return out.toString()
    }
    private fun png(d: Drawable): String {
        val b = Bitmap.createBitmap(96, 96, Bitmap.Config.ARGB_8888); d.setBounds(0, 0, 96, 96); d.draw(Canvas(b))
        return "data:image/png;base64," + Base64.encodeToString(ByteArrayOutputStream().also { b.compress(Bitmap.CompressFormat.PNG, 100, it) }.toByteArray(), Base64.NO_WRAP)
    }
    fun open(id: String) {
        try { act.packageManager.getLaunchIntentForPackage(id)?.let { act.startActivity(it.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) } } catch (e: Exception) { Log.w("LobotoGraph", "music: open $id", e) }
    }
    fun playing() = audio.isMusicActive
    fun key(k: String) {
        val c = when (k) {
            "prev" -> KeyEvent.KEYCODE_MEDIA_PREVIOUS; "next" -> KeyEvent.KEYCODE_MEDIA_NEXT; "play" -> KeyEvent.KEYCODE_MEDIA_PLAY
            "toggle" -> if (playing()) KeyEvent.KEYCODE_MEDIA_PAUSE else KeyEvent.KEYCODE_MEDIA_PLAY
            else -> return
        }
        audio.dispatchMediaKeyEvent(KeyEvent(KeyEvent.ACTION_DOWN, c)); audio.dispatchMediaKeyEvent(KeyEvent(KeyEvent.ACTION_UP, c))
    }
}
