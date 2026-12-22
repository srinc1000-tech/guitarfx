package com.brainjar.fx

import android.content.Context
import android.net.Uri
import android.provider.OpenableColumns
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.InputStream
import java.util.concurrent.Executors
import java.util.zip.ZipInputStream

/** The user's Neural Amp Modeler captures (.nam files), kept in the app's own storage. */
class NamLibrary(private val ctx: Context, private val event: (JSONObject) -> Unit) {
    private val pool = Executors.newSingleThreadExecutor()
    private val dir get() = File(ctx.filesDir, "nam").apply { mkdirs() }
    private val maxBytes = 30L * 1024 * 1024

    private fun safe(name: String) = name.substringAfterLast('/').substringAfterLast('\\').removeSuffix(".nam").removeSuffix(".NAM")
        .replace(Regex("[^\\p{L}\\p{N} _.()+-]"), "_").trim().trimStart('.').take(80).ifEmpty { "Capture" }
    private fun file(name: String) = File(dir, safe(name) + ".nam")
    private fun demo() = File(ctx.cacheDir, "demo.nam").apply { ctx.assets.open("www/nam/demo.nam").use { i -> outputStream().use { i.copyTo(it) } } }

    /** a small side file with the details to show, so listing stays quick */
    private fun describe(f: File): JSONObject {
        val side = File(f.path + ".info")
        if (side.exists()) try { return JSONObject(side.readText()) } catch (_: Exception) {}
        val o = JSONObject(f.readText()); if (!o.has("architecture")) throw IllegalArgumentException("not a NAM capture")
        val m = o.optJSONObject("metadata") ?: JSONObject()
        fun s(k: String) = if (m.isNull(k)) "" else m.optString(k, "")
        val d = JSONObject().put("name", f.name.removeSuffix(".nam"))
            .put("gear", listOf(s("gear_make"), s("gear_model")).filter { it.isNotEmpty() }.joinToString(" "))
            .put("type", s("gear_type")).put("tone", s("tone_type")).put("by", s("modeled_by"))
            .put("arch", o.optString("architecture")).put("rate", o.optDouble("sample_rate", 48000.0))
        side.writeText(d.toString()); return d
    }

    fun list(): String = JSONArray().apply {
        dir.listFiles()?.filter { it.name.endsWith(".nam") }?.sortedBy { it.name.lowercase() }?.forEach { f -> try { put(describe(f)) } catch (_: Exception) {} }
    }.toString()

    fun delete(name: String): Boolean { val f = file(name); File(f.path + ".info").delete(); return f.delete() }

    private fun store(name: String, input: InputStream): String {
        val f = file(name); val tmp = File(dir, "import.tmp")
        try {
            var total = 0L; val buf = ByteArray(65536)
            tmp.outputStream().use { out -> while (true) { val n = input.read(buf); if (n < 0) break; total += n; if (total > maxBytes) throw IllegalArgumentException("file is too big"); out.write(buf, 0, n) } }
            val o = JSONObject(tmp.readText()); if (!o.has("architecture")) throw IllegalArgumentException("not a NAM capture")
            File(f.path + ".info").delete(); f.delete()
            if (!tmp.renameTo(f)) throw IllegalStateException("could not save")
            describe(f); return f.name.removeSuffix(".nam")
        } finally { tmp.delete() }
    }

    fun import(uris: List<Uri>) = pool.execute {
        val added = JSONArray(); var failed = 0
        for (u in uris) try {
            val name = ctx.contentResolver.query(u, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { if (it.moveToFirst()) it.getString(0) else null } ?: "Capture"
            ctx.contentResolver.openInputStream(u)!!.use { raw ->
                if (name.lowercase().endsWith(".zip")) {
                    val zip = ZipInputStream(raw); var n = 0
                    while (n < 200) {
                        val e = zip.nextEntry ?: break
                        if (e.isDirectory || !e.name.lowercase().endsWith(".nam") || e.name.contains("__MACOSX")) continue
                        n++; try { added.put(store(e.name, zip)) } catch (_: Exception) { failed++ }
                    }
                    if (n == 0) failed++
                } else added.put(store(name, raw))
            }
        } catch (_: Exception) { failed++ }
        event(JSONObject().put("ev", "imported").put("added", added).put("failed", failed))
    }

    /** name "" = the built-in capture */
    fun load(name: String, light: Boolean) = pool.execute {
        val r = try {
            val f = if (name.isEmpty()) demo() else file(name)
            if (!f.exists()) "missing" else NativeEngine.namLoad(f.absolutePath, light)
        } catch (t: Throwable) { t.message ?: "error" }
        event(JSONObject().put("ev", "loaded").put("name", name).put("error", r))
    }
}
