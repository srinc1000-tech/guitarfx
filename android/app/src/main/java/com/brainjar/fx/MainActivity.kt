package com.brainjar.fx

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.ContentValues
import android.content.pm.PackageManager
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager
import android.os.SystemClock
import android.os.Bundle
import android.os.Looper
import android.os.Handler
import android.media.AudioManager
import android.media.AudioDeviceInfo
import android.media.AudioDeviceCallback
import android.os.Environment
import android.provider.MediaStore
import android.view.WindowManager
import android.webkit.JavascriptInterface
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.webkit.WebViewAssetLoader
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * The interface is the same web UI as the browser version (bundled in assets/www), shown in a
 * WebView. Audio does NOT go through the WebView: the page talks to the native Oboe engine through
 * the `NativeAudio` JavaScript bridge below.
 */
private const val PICK_NAM = 71
private const val PICK_WEB = 72

class MainActivity : Activity() {
    private lateinit var web: WebView
    private val namLib by lazy { NamLibrary(this) { o -> web.post { web.evaluateJavascript("window.onNam && window.onNam($o)", null) } } }
    private var webFile: android.webkit.ValueCallback<Array<android.net.Uri>>? = null
    private var picking = false   // the file picker is open over the app: not the moment to update
    private fun pickFile(code: Int, many: Boolean) = try {
        @Suppress("DEPRECATION")
        startActivityForResult(android.content.Intent(android.content.Intent.ACTION_OPEN_DOCUMENT).addCategory(android.content.Intent.CATEGORY_OPENABLE)
            .setType("*/*").putExtra(android.content.Intent.EXTRA_ALLOW_MULTIPLE, many), code); picking = true; true
    } catch (e: Exception) { false }
    @Deprecated("Deprecated in Java")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: android.content.Intent?) {
        @Suppress("DEPRECATION") super.onActivityResult(requestCode, resultCode, data)
        picking = false
        val clip = data?.clipData
        val uris = if (resultCode != RESULT_OK) emptyList() else if (clip != null) (0 until clip.itemCount).map { clip.getItemAt(it).uri } else listOfNotNull(data?.data)
        when (requestCode) {
            PICK_NAM -> if (uris.isNotEmpty()) namLib.import(uris)
            PICK_WEB -> { webFile?.onReceiveValue(uris.toTypedArray()); webFile = null }
        }
    }
    private val kbSamples by lazy { KbSamples(this) { i, ok -> web.post { web.evaluateJavascript("window.onKbLoaded && window.onKbLoaded($i, $ok)", null) } } }
    private var wantAudio = false
    private lateinit var billing: Billing
    private lateinit var foot: FootMidi
    private lateinit var updater: Updater
    private var sensors: SensorManager? = null
    private var accel: Sensor? = null
    private var lastMotion = 0L
    /** Face-down detection for the hologram: the accelerometer's z axis, ~20 times a second. */
    private val motion = object : SensorEventListener {
        override fun onSensorChanged(e: SensorEvent) {
            val now = SystemClock.uptimeMillis()
            if (now - lastMotion < 50) return
            lastMotion = now
            val z = e.values[2]
            if (z.isNaN()) return
            web.evaluateJavascript("window.Holo && Holo.nativeMotion && Holo.nativeMotion($z)", null)
        }
        override fun onAccuracyChanged(sensor: Sensor?, accuracy: Int) {}
    }
    private var maxBright = true
    private fun applyBrightness() {
        val lp = window.attributes
        lp.screenBrightness = if (maxBright) WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_FULL else WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_NONE
        window.attributes = lp
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        maxBright = getSharedPreferences("ui", MODE_PRIVATE).getBoolean("maxBright", true)
        toSpeaker = getSharedPreferences("ui", MODE_PRIVATE).getBoolean("speaker", false)
        applyBrightness()
        sensors = getSystemService(SENSOR_SERVICE) as? SensorManager
        accel = sensors?.getDefaultSensor(Sensor.TYPE_ACCELEROMETER)
        hideSystemBars()

        val loader = WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()
        web = WebView(this)
        web.setBackgroundColor(0xFF07090C.toInt())
        web.settings.javaScriptEnabled = true
        web.settings.domStorageEnabled = true
        web.settings.mediaPlaybackRequiresUserGesture = false
        web.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
                loader.shouldInterceptRequest(request.url)
            // links to real websites (privacy policy, etc.) open in the phone's browser
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val u = request.url
                if (u.host == "appassets.androidplatform.net") return false
                return try { startActivity(android.content.Intent(android.content.Intent.ACTION_VIEW, u)); true } catch (e: Exception) { true }
            }
        }
        // without this the page's name / confirm boxes and file inputs silently do nothing
        if (applicationInfo.flags and android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE != 0) WebView.setWebContentsDebuggingEnabled(true)
        web.webChromeClient = object : android.webkit.WebChromeClient() {
            // instead of Android's grey play-button picture while a video opens
            private val noPoster = android.graphics.Bitmap.createBitmap(1, 1, android.graphics.Bitmap.Config.ARGB_8888)
            override fun getDefaultVideoPoster(): android.graphics.Bitmap = noPoster
            override fun onShowFileChooser(v: WebView, cb: android.webkit.ValueCallback<Array<android.net.Uri>>, p: FileChooserParams): Boolean {
                webFile?.onReceiveValue(null); webFile = cb
                if (!pickFile(PICK_WEB, false)) { webFile = null; return false }
                return true
            }
        }
        billing = Billing(this) { state ->
            web.post { web.evaluateJavascript("window.onProChanged && window.onProChanged('$state')", null) }
        }
        foot = FootMidi(this) { code -> web.post { web.evaluateJavascript(code, null) } }
        updater = Updater(this) { o -> web.post { web.evaluateJavascript("window.onUpdate && window.onUpdate($o)", null) } }
        web.addJavascriptInterface(Bridge(), "NativeAudio")
        setContentView(web)
        web.loadUrl("https://appassets.androidplatform.net/assets/www/index.html")
        foot.start()
        (getSystemService(AUDIO_SERVICE) as AudioManager).registerAudioDeviceCallback(deviceCallback, Handler(Looper.getMainLooper()))
    }

    private fun hideSystemBars() {
        WindowCompat.setDecorFitsSystemWindows(window, false)
        WindowInsetsControllerCompat(window, window.decorView).apply {
            hide(WindowInsetsCompat.Type.systemBars())
            systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        }
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) hideSystemBars()
    }

    // ---- audio input: external devices (the 3.5 mm jack, USB audio). The phone's own mic only while the user has picked it
    // in the menu; that choice is forgotten when the app closes, so it never comes on by itself.
    @Volatile private var useMic = false
    private val externalTypes = setOf(
        AudioDeviceInfo.TYPE_WIRED_HEADSET, AudioDeviceInfo.TYPE_USB_DEVICE, AudioDeviceInfo.TYPE_USB_HEADSET,
        AudioDeviceInfo.TYPE_LINE_ANALOG, AudioDeviceInfo.TYPE_LINE_DIGITAL, AudioDeviceInfo.TYPE_USB_ACCESSORY,
    )
    @Volatile private var inputInfo = JSONObject()
    private fun externalInputId(): Int {
        val am = getSystemService(AUDIO_SERVICE) as AudioManager
        if (useMic) {
            val mic = am.getDevices(AudioManager.GET_DEVICES_INPUTS).firstOrNull { it.type == AudioDeviceInfo.TYPE_BUILTIN_MIC }
            if (mic != null) { inputInfo = JSONObject().put("name", "").put("kind", "this device's own microphone").put("mic", true); return mic.id }
        }
        val ins = am.getDevices(AudioManager.GET_DEVICES_INPUTS).filter { it.type in externalTypes }
        val d = ins.firstOrNull { it.type == AudioDeviceInfo.TYPE_USB_DEVICE || it.type == AudioDeviceInfo.TYPE_USB_HEADSET } ?: ins.firstOrNull()
        inputInfo = if (d == null) JSONObject() else JSONObject().apply {
            put("name", d.productName?.toString() ?: "")
            put("kind", when (d.type) {
                AudioDeviceInfo.TYPE_WIRED_HEADSET -> "headphone jack"
                AudioDeviceInfo.TYPE_LINE_ANALOG -> "line in"
                else -> "USB audio (adapter or interface)"
            })
            put("rates", JSONArray().apply { d.sampleRates.forEach { put(it) } })
        }
        return d?.id ?: 0
    }
    /** "Phone speaker" in Settings: the sound stays on the built-in speaker even with the guitar adapter plugged in. */
    @Volatile private var toSpeaker = false
    private fun outputId(): Int = if (!toSpeaker) 0 else (getSystemService(AUDIO_SERVICE) as AudioManager)
        .getDevices(AudioManager.GET_DEVICES_OUTPUTS).firstOrNull { it.type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER }?.id ?: 0
    private var lastInputId = -1
    private fun inputChanged() {
        val id = externalInputId()
        if (id == lastInputId) return
        lastInputId = id
        if (wantAudio) NativeEngine.start(id, outputId())
        web.post { web.evaluateJavascript("window.onInputDevice && window.onInputDevice(${id > 0})", null) }
    }
    private val deviceCallback = object : AudioDeviceCallback() {
        override fun onAudioDevicesAdded(added: Array<out AudioDeviceInfo>) = inputChanged()
        override fun onAudioDevicesRemoved(removed: Array<out AudioDeviceInfo>) = inputChanged()
    }

    override fun onDestroy() { if (::foot.isInitialized) foot.close(); super.onDestroy() }

    // stop audio when the app leaves the screen, resume when it comes back
    override fun onStop() { super.onStop(); if (wantAudio) NativeEngine.stop(); sensors?.unregisterListener(motion); if (::foot.isInitialized) foot.pause(); if (::updater.isInitialized && !picking) updater.stopped() }
    override fun onStart() {
        super.onStart(); if (wantAudio) NativeEngine.start(externalInputId(), outputId())
        accel?.let { sensors?.registerListener(motion, it, SensorManager.SENSOR_DELAY_UI) }
        if (::foot.isInitialized) foot.resume()
        if (::updater.isInitialized) updater.started()
        if (::billing.isInitialized) billing.refresh() // a pending payment may have gone through
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == FootMidi.PERM_REQUEST) {
            foot.onPermissionResult(grantResults.isNotEmpty() && grantResults.all { it == PackageManager.PERMISSION_GRANTED })
            return
        }
        val ok = grantResults.isNotEmpty() && grantResults[0] == PackageManager.PERMISSION_GRANTED
        web.post { web.evaluateJavascript("window.onNativePermission && window.onNativePermission($ok)", null) }
    }

    /** Copies a WAV from the cache into Music/Loboto-Tone so it shows up in Files and music apps. */
    private fun saveToMusic(tmp: File, name: String): Boolean = try {
        val values = ContentValues().apply {
            put(MediaStore.Audio.Media.DISPLAY_NAME, name)
            put(MediaStore.Audio.Media.MIME_TYPE, "audio/wav")
            put(MediaStore.Audio.Media.RELATIVE_PATH, Environment.DIRECTORY_MUSIC + "/Loboto-Tone")
        }
        val uri = contentResolver.insert(MediaStore.Audio.Media.EXTERNAL_CONTENT_URI, values)
        if (uri != null) {
            contentResolver.openOutputStream(uri)?.use { out -> tmp.inputStream().use { it.copyTo(out) } }
            true
        } else false
    } catch (e: Exception) { false } finally { tmp.delete() }

    private fun stamp() = SimpleDateFormat("yyyy-MM-dd-HH-mm-ss", Locale.US).format(Date())

    inner class Bridge {
        @JavascriptInterface fun isNative() = true
        @JavascriptInterface fun version(): String =
            try { packageManager.getPackageInfo(packageName, 0).versionName ?: "" } catch (e: Exception) { "" }

        // ---- updates (website version only; "" on Google Play)
        @JavascriptInterface fun updState(): String = updater.state()
        @JavascriptInterface fun updCheck() = updater.check()
        @JavascriptInterface fun updInstall() { runOnUiThread { updater.install() } }
        @JavascriptInterface fun updAuto(on: Boolean) = updater.setAuto(on)
        @JavascriptInterface fun updSafe(safe: Boolean) = updater.setSafe(safe)

        // ---- Lobotone Pro (Google Play one-time purchase)
        @JavascriptInterface fun proState(): String = billing.state
        @JavascriptInterface fun proPrice(): String = billing.price
        @JavascriptInterface fun buyPro(): String = billing.buy()
        @JavascriptInterface fun restorePro() = billing.refresh()

        // ---- foot controller (USB / Bluetooth MIDI)
        @JavascriptInterface fun footStatus(): String = foot.statusJson()
        @JavascriptInterface fun setMaxBrightness(on: Boolean) {
            runOnUiThread {
                maxBright = on
                getSharedPreferences("ui", MODE_PRIVATE).edit().putBoolean("maxBright", on).apply()
                applyBrightness()
            }
        }
        @JavascriptInterface fun footConnect() { runOnUiThread { foot.connect() } }
        @JavascriptInterface fun footForget(address: String) { runOnUiThread { foot.forget(address) } }
        @JavascriptInterface fun footConnectTo(address: String) { runOnUiThread { foot.connectTo(address) } }

        /** "ok", "permission" (asked; page gets onNativePermission), or "error" */
        @JavascriptInterface fun start(): String {
            if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
                runOnUiThread { requestPermissions(arrayOf(Manifest.permission.RECORD_AUDIO), 1) }
                return "permission"
            }
            val ok = NativeEngine.start(externalInputId(), outputId())
            wantAudio = ok
            return if (ok) "ok" else "error"
        }
        /** the phone's own microphone instead of the guitar input; false if there is none */
        @JavascriptInterface fun setMic(on: Boolean): Boolean {
            useMic = on
            if (wantAudio) { val id = externalInputId(); lastInputId = id; NativeEngine.start(id, outputId()); return NativeEngine.hasInput() }
            return true
        }
        @JavascriptInterface fun setSpeaker(on: Boolean) {
            if (on == toSpeaker) return
            toSpeaker = on
            getSharedPreferences("ui", MODE_PRIVATE).edit().putBoolean("speaker", on).apply()
            if (wantAudio) NativeEngine.start(externalInputId(), outputId())
        }
        @JavascriptInterface fun speaker() = toSpeaker
        /** where the sound really goes: "speaker", "other" or "" when off */
        @JavascriptInterface fun outputRoute(): String {
            val id = NativeEngine.outputId(); if (id == 0) return ""
            val d = (getSystemService(AUDIO_SERVICE) as AudioManager).getDevices(AudioManager.GET_DEVICES_OUTPUTS).firstOrNull { it.id == id } ?: return ""
            return if (d.type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER) "speaker" else "other"
        }
        @JavascriptInterface fun stop() { wantAudio = false; NativeEngine.stop() }
        @JavascriptInterface fun setParam(key: String, value: Double) = NativeEngine.setParam(key, value)
        @JavascriptInterface fun command(name: String) {
            val c = when (name) {
                "main" -> NativeEngine.LOOP_MAIN; "stop" -> NativeEngine.LOOP_STOP; "undo" -> NativeEngine.LOOP_UNDO
                "redo" -> NativeEngine.LOOP_REDO; "clear" -> NativeEngine.LOOP_CLEAR; "metroReset" -> NativeEngine.METRO_RESET
                else -> 0
            }
            if (c != 0) NativeEngine.command(c)
        }
        /** meters as JSON for the page's ~25 fps poll */
        @JavascriptInterface fun poll(): String {
            NativeEngine.restartIfNeeded()
            val m = NativeEngine.meters()
            val states = arrayOf("empty", "rec", "play", "odub", "stop")
            return JSONObject().apply {
                put("inPeak", m[0].toDouble()); put("outPeak", m[1].toDouble()); put("gate", m[2].toDouble())
                put("level", m[3].toDouble()); put("bass", m[4].toDouble()); put("high", m[5].toDouble())
                put("beat", m[6].toInt())
                put("loop", JSONObject().apply {
                    put("state", states.getOrElse(m[7].toInt()) { "empty" }); put("pos", m[8].toInt()); put("len", m[9].toInt())
                    put("recLen", m[10].toInt()); put("layers", m[11].toInt()); put("redo", m[12].toInt())
                    put("bars", m[13].toInt()); put("target", m[14].toInt())
                })
                put("sampleRate", m[16].toInt()); put("latencyMs", m[17].toDouble()); put("running", m[18] > 0); put("extIn", NativeEngine.hasInput()); put("input", inputInfo)
                if (m.size > 20) put("wah", m[20].toDouble())
                if (m.size > 22) { put("pcIn", m[21].toDouble()); put("pcNote", m[22].toDouble()) }
                if (m.size > 35) put("st", JSONObject().apply {
                    put("state", m[23].toInt()); put("pos", m[24].toDouble())
                    put("lens", JSONArray().apply { for (t in 0 until 8) put(m[25 + t].toInt()) })
                    put("undo", m[33] > 0); put("recT", m[34].toInt()); put("dirty", m[35].toInt()); put("max", 300 * m[16].toInt())
                })
            }.toString()
        }
        @JavascriptInterface fun pitch(): Float = NativeEngine.pitch()
        @JavascriptInterface fun startRecording() = NativeEngine.startRecording()
        /** returns JSON {ok, name, seconds} */
        @JavascriptInterface fun stopRecording(): String {
            val name = "take-${stamp()}.wav"
            val tmp = File(cacheDir, name)
            val secs = NativeEngine.stopRecording(tmp.absolutePath)
            val ok = secs > 0 && saveToMusic(tmp, name)
            return JSONObject().put("ok", ok).put("name", name).put("seconds", secs.toDouble()).toString()
        }
        // ---- studio (multitrack + drums)
        // ---- Neural Amp Modeler captures
        @JavascriptInterface fun namList(): String = namLib.list()
        @JavascriptInterface fun namImport() { web.post { pickFile(PICK_NAM, true) } }
        @JavascriptInterface fun namLoad(name: String, light: Boolean) = namLib.load(name, light)
        @JavascriptInterface fun namTest() = NativeEngine.command(0x30000)
        @JavascriptInterface fun namDelete(name: String): Boolean = namLib.delete(name)
        @JavascriptInterface fun namInfo(): String = NativeEngine.namInfo().let { JSONObject().put("loaded", it[0] > 0).put("load", it[1].toDouble()).put("slim", it[2] > 0).put("rate", it[3].toDouble()).toString() }
        /** keyboard: load a sound's recorded notes in the background (onKbLoaded(i, ok) when ready) */
        @JavascriptInterface fun kbPrepare(sound: Int) = kbSamples.prepare(sound)
        @JavascriptInterface fun kbLoaded(sound: Int): Boolean = kbSamples.loaded(sound)
        /** keyboard synth: velocity 0 = key released */
        @JavascriptInterface fun kbNote(note: Int, vel: Int) = NativeEngine.command(0x10000 + (note and 127) * 128 + (vel and 127))
        @JavascriptInterface fun kbAllOff() = NativeEngine.command(0x20000)
        @JavascriptInterface fun studio(cmd: String, arg: Int): Boolean {
            val c = when (cmd) { "play" -> 1; "stop" -> 2; "rec" -> 3; "seek" -> 4; "clear" -> 5; "undo" -> 6; else -> 0 }
            return c != 0 && NativeEngine.studioCmd(c, arg)
        }
        @JavascriptInterface fun studioDrums(pat: String, arr: String) {
            fun bytes(s: String) = if (s.isEmpty()) ByteArray(0) else s.split(',').map { it.trim().toInt().toByte() }.toByteArray()
            NativeEngine.studioDrums(bytes(pat), bytes(arr))
        }
        @JavascriptInterface fun studioPeaks(track: Int, from: Int): String = NativeEngine.studioPeaks(track, from)
        private fun songsDir() = File(filesDir, "songs").apply { mkdirs() }
        private fun songDir(name: String): File? {
            val safe = name.trim().replace(Regex("[^A-Za-z0-9 _.-]"), "_").take(60).trim()
            return if (safe.isEmpty() || safe.startsWith(".")) null else File(songsDir(), safe)
        }
        @JavascriptInterface fun songList(): String = JSONArray().apply {
            songsDir().listFiles()?.filter { File(it, "song.json").exists() }?.sortedByDescending { File(it, "song.json").lastModified() }?.forEach {
                put(JSONObject().put("name", it.name).put("modified", File(it, "song.json").lastModified()))
            }
        }.toString()
        /** saves the song description and its tracks (all = rewrite every track, else only changed ones) */
        @JavascriptInterface fun songSave(name: String, meta: String, all: Boolean): String {
            val dir = songDir(name) ?: return JSONObject().put("ok", false).toString()
            dir.mkdirs()
            val sr = NativeEngine.studioSave(dir.absolutePath, all)
            val m = JSONObject(meta).put("sampleRate", sr)
            File(dir, "song.json").writeText(m.toString())
            return JSONObject().put("ok", sr > 0).put("name", dir.name).toString()
        }
        @JavascriptInterface fun songLoad(name: String): String {
            val dir = songDir(name) ?: return ""
            val f = File(dir, "song.json"); if (!f.exists()) return ""
            val m = JSONObject(f.readText())
            NativeEngine.studioCmd(2, 0); Thread.sleep(30)
            NativeEngine.studioLoad(dir.absolutePath, m.optInt("sampleRate", 48000))
            return m.toString()
        }
        @JavascriptInterface fun songDelete(name: String): Boolean = songDir(name)?.let { it.exists() && it.deleteRecursively() } ?: false
        @JavascriptInterface fun songRename(from: String, to: String): Boolean {
            val a = songDir(from) ?: return false; val b = songDir(to) ?: return false
            return a.exists() && !b.exists() && a.renameTo(b)
        }
        @JavascriptInterface fun studioExport(song: String): String {
            val tmp = File(cacheDir, "song.wav")
            val secs = NativeEngine.studioExport(tmp.absolutePath)
            val safe = song.replace(Regex("[^A-Za-z0-9 _-]"), "").trim().replace(' ', '-').ifEmpty { "song" }
            val name = "$safe-${stamp()}.wav"
            val ok = secs > 0 && saveToMusic(tmp, name)
            return JSONObject().put("ok", ok).put("name", name).put("seconds", secs.toDouble()).toString()
        }
        @JavascriptInterface fun exportLoop(bpm: Int): String {
            val tmp = File(cacheDir, "loop.wav")
            val bars = NativeEngine.exportLoop(tmp.absolutePath)
            if (bars < 0) return JSONObject().put("ok", false).put("empty", true).toString()
            val name = "loop-${bpm}bpm${if (bars > 0) "-${bars}bars" else ""}-${stamp()}.wav"
            val ok = saveToMusic(tmp, name)
            return JSONObject().put("ok", ok).put("name", name).toString()
        }
    }
}
