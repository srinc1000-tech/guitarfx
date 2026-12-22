package com.brainjar.fx

import android.content.Context
import android.media.AudioFormat
import android.media.MediaCodec
import android.media.MediaExtractor
import android.media.MediaFormat
import org.json.JSONObject
import java.io.File
import java.nio.ByteOrder
import java.util.concurrent.Executors

private const val DRUMS = 6

/**
 * Keyboard instrument samples. Each sound is one Ogg Vorbis file of recorded notes (Fluid R3 GM, CC BY 3.0)
 * plus a JSON index. Decoded on a background thread the first time the sound is used, then handed to the engine.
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
        // MediaExtractor needs a seekable file, so copy the asset out once
        val stamp = ctx.packageManager.getPackageInfo(ctx.packageName, 0).lastUpdateTime
        val ogg = File(ctx.cacheDir, "kb-$key-$stamp.ogg")
        // drop copies left by earlier app versions: their note positions differ
        ctx.cacheDir.listFiles()?.forEach { if (it.name.startsWith("kb-$key") && it.name != ogg.name) it.delete() }
        if (!ogg.exists() || ogg.length() == 0L) ctx.assets.open("www/samples/$key.ogg").use { input -> ogg.outputStream().use { input.copyTo(it) } }
        val (pcm, sr) = decode(ogg.absolutePath, index.optInt("len", 0))
        // line the decoded audio up with the index: find the first note's fingerprint (decoders may add or drop a few samples)
        val shift = alignShift(pcm, index.optJSONArray("fp"), index.optInt("fpAt", 0))
        val notes = index.getJSONArray("notes")
        val flat = IntArray(notes.length() * 5)
        for (k in 0 until notes.length()) {
            val n = notes.getJSONObject(k)
            if (i == DRUMS) {
                flat[k * 5] = n.getInt("i"); flat[k * 5 + 1] = n.getInt("v"); flat[k * 5 + 2] = n.getInt("s") + shift; flat[k * 5 + 3] = n.getInt("n")
                continue
            }
            flat[k * 5] = n.getInt("m"); flat[k * 5 + 1] = n.getInt("s") + shift; flat[k * 5 + 2] = n.getInt("n")
            flat[k * 5 + 3] = n.getInt("ls"); flat[k * 5 + 4] = n.getInt("le")
        }
        if (i == DRUMS) return NativeEngine.drumLoad(pcm, sr, flat) || loaded(i)
        return NativeEngine.kbLoad(i, pcm, sr, flat) || loaded(i)
    }

    private fun alignShift(d: ShortArray, fpJ: org.json.JSONArray?, at: Int): Int {
        if (fpJ == null || fpJ.length() == 0) return 0
        val fp = DoubleArray(fpJ.length()) { fpJ.getDouble(it) }
        var rn = 0.0; for (v in fp) rn += v * v; rn = Math.sqrt(rn) + 1e-9
        var best = -2.0; var bs = 0
        for (sh in -2048..2048) {
            val a = at + sh; if (a < 0 || a + fp.size > d.size) continue
            var dot = 0.0; var sn = 0.0
            for (k in fp.indices) { val x = d[a + k].toDouble(); dot += x * fp[k]; sn += x * x }
            val c = dot / (Math.sqrt(sn) * rn + 1e-12)
            if (c > best) { best = c; bs = sh }
        }
        return bs
    }

    private fun decode(path: String, expected: Int): Pair<ShortArray, Int> {
        val ex = MediaExtractor(); ex.setDataSource(path)
        val fmt = ex.getTrackFormat(0); ex.selectTrack(0)
        val sr = fmt.getInteger(MediaFormat.KEY_SAMPLE_RATE)
        var channels = fmt.getInteger(MediaFormat.KEY_CHANNEL_COUNT)
        val codec = MediaCodec.createDecoderByType(fmt.getString(MediaFormat.KEY_MIME)!!)
        codec.configure(fmt, null, null, 0); codec.start()
        var out = ShortArray(if (expected > 0) expected + 4096 else 1 shl 20); var len = 0
        var floatPcm = false
        val info = MediaCodec.BufferInfo(); var inDone = false; var outDone = false
        while (!outDone) {
            if (!inDone) {
                val ii = codec.dequeueInputBuffer(10000)
                if (ii >= 0) {
                    val n = ex.readSampleData(codec.getInputBuffer(ii)!!, 0)
                    if (n < 0) { codec.queueInputBuffer(ii, 0, 0, 0, MediaCodec.BUFFER_FLAG_END_OF_STREAM); inDone = true }
                    else { codec.queueInputBuffer(ii, 0, n, ex.sampleTime, 0); ex.advance() }
                }
            }
            val oi = codec.dequeueOutputBuffer(info, 10000)
            if (oi == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                val of = codec.outputFormat
                channels = of.getInteger(MediaFormat.KEY_CHANNEL_COUNT)
                floatPcm = of.containsKey(MediaFormat.KEY_PCM_ENCODING) && of.getInteger(MediaFormat.KEY_PCM_ENCODING) == AudioFormat.ENCODING_PCM_FLOAT
            } else if (oi >= 0) {
                val ob = codec.getOutputBuffer(oi)!!
                ob.position(info.offset); ob.limit(info.offset + info.size); ob.order(ByteOrder.nativeOrder())
                val frames = if (floatPcm) info.size / 4 / channels else info.size / 2 / channels
                if (len + frames > out.size) out = out.copyOf(maxOf(out.size * 2, len + frames))
                if (floatPcm) { val fb = ob.asFloatBuffer(); for (f in 0 until frames) out[len + f] = (fb.get(f * channels).coerceIn(-1f, 1f) * 32767f).toInt().toShort() }
                else { val sb = ob.asShortBuffer(); for (f in 0 until frames) out[len + f] = sb.get(f * channels) }
                len += frames
                codec.releaseOutputBuffer(oi, false)
                if (info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM != 0) outDone = true
            }
        }
        codec.stop(); codec.release(); ex.release()
        return Pair(out.copyOf(len), sr)
    }
}
