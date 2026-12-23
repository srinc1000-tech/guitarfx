package com.brainjar.fx

import android.content.Context
import org.json.JSONObject
import java.util.concurrent.Executors

private const val DRUMS = 6

/**
 * Keyboard instrument samples. Each sound is one Ogg Vorbis file of recorded notes
 * plus a JSON index. Decoded in the engine, on a background thread, the first time the sound is used.
 */
class KbSamples(private val ctx: Context, private val done: (Int, Boolean) -> Unit) {
    private val keys = arrayOf("piano", "organ", "epiano", "synth", "bass", "strings", "drums")
    private val pool = Executors.newSingleThreadExecutor()
    private val busy = BooleanArray(keys.size)

    /** sounds 0-5 are the keyboard instruments, 6 is the drum kit */
    fun loaded(i: Int): Boolean = if (i == DRUMS) NativeEngine.drumLoaded() else NativeEngine.kbLoaded(i)

    fun prepare(i: Int) {
        if (i !in keys.indices) return
        if (loaded(i)) { done(i, true); return }
        synchronized(busy) { if (busy[i]) return; busy[i] = true }
        pool.execute {
            val ok = try { load(i) } catch (t: Throwable) { false }
            synchronized(busy) { busy[i] = false }
            done(i, ok)
        }
    }

    private fun load(i: Int): Boolean {
        if (loaded(i)) return true
        val key = keys[i]
        val index = JSONObject(ctx.assets.open("www/samples/$key.json").bufferedReader().readText())
        val ogg = ctx.assets.open("www/samples/$key.ogg").use { it.readBytes() }
        ctx.cacheDir.listFiles()?.forEach { if (it.name.startsWith("kb-")) it.delete() }   // left by older versions
        val notes = index.getJSONArray("notes")
        val flat = ArrayList<Int>()
        for (k in 0 until notes.length()) {
            val n = notes.getJSONObject(k)
            if (i == DRUMS) for (f in arrayOf("i", "v", "s", "n")) flat.add(n.getInt(f))
            else { flat.add(n.getInt("m")); flat.add(n.optInt("v", 127)); for (f in arrayOf("s", "n", "ls", "le")) flat.add(n.getInt(f)) }
        }
        val ok = if (i == DRUMS) NativeEngine.drumLoad(ogg, flat.toIntArray()) else NativeEngine.kbLoad(i, ogg, flat.toIntArray())
        return ok || loaded(i)
    }
}
