package com.brainjar.fx

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothManager
import android.bluetooth.le.BluetoothLeScanner
import android.bluetooth.le.ScanCallback
import android.bluetooth.le.ScanFilter
import android.bluetooth.le.ScanResult
import android.bluetooth.le.ScanSettings
import android.content.Context
import android.content.pm.PackageManager
import android.media.midi.MidiDevice
import android.media.midi.MidiDeviceInfo
import android.media.midi.MidiManager
import android.media.midi.MidiOutputPort
import android.media.midi.MidiReceiver
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.ParcelUuid
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

/**
 * Foot controllers and MIDI keyboards: USB MIDI (opened automatically when plugged in) and Bluetooth LE MIDI
 * (found with a scan for the standard BLE-MIDI service, then opened through MidiManager).
 * Incoming channel messages are handed to the page as onFootMidi(status, data1, data2);
 * the page decides what each footswitch does.
 */
class FootMidi(private val act: Activity, private val js: (String) -> Unit) {
    companion object {
        val MIDI_SERVICE: UUID = UUID.fromString("03B80E5A-EDE8-4B33-A751-6CE34EC4C700")
        const val SCAN_MS = 8000L
        // names cheap BLE-MIDI pedals use when they don't advertise the MIDI service
        val LIKELY = Regex("chocolate|m-?vave|midi|foot|pedal|cube|airstep|blueboard|widi", RegexOption.IGNORE_CASE)
        const val PERM_REQUEST = 2
        const val MAX_SAVED = 4
        const val RETRY_MS = 15000L
        // Android lets an app open 64 Bluetooth MIDI connections, never gives back the failed ones, and throws an error at the
        // next. So the app looks for a remembered device's signal first, opens it only when it is there, and stops well before 64.
        const val MAX_FAILED = 40
        const val LOOK_MS = 4000L
        @Volatile private var failed = 0      // for as long as the app's process lives
    }

    private val mm: MidiManager? = act.getSystemService(Context.MIDI_SERVICE) as? MidiManager
    private val handler = Handler(Looper.getMainLooper())
    private val open = ConcurrentHashMap<Int, MidiDevice>()
    private val ports = HashMap<Int, MutableList<MidiOutputPort>>()
    private val prefs = act.getSharedPreferences("foot", Context.MODE_PRIVATE)
    @Volatile private var status = "none"
    @Volatile private var name = ""
    private var scanning = false
    private var scanner: BluetoothLeScanner? = null
    private var started = false

    private var choices = JSONArray()
    fun statusJson(): String = JSONObject().put("status", status).put("name", name).put("devices", choices).put("saved", savedJson()).toString()

    // Bluetooth devices connected before, newest first: [{a: address, n: name}]. All of them reconnect by themselves.
    private val addrId = ConcurrentHashMap<String, Int>()      // address -> open MIDI device
    private var pending: String? = null              // a quiet reconnect that is under way
    private var pendingAt = 0L
    private var foreground = true
    private fun saved(): MutableList<Pair<String, String>> {
        val out = mutableListOf<Pair<String, String>>()
        try { val a = JSONArray(prefs.getString("bts", "[]")); for (i in 0 until a.length()) a.getJSONObject(i).let { out.add(it.getString("a") to it.optString("n")) } } catch (e: Exception) {}
        prefs.getString("bt", null)?.let { old -> if (out.none { it.first == old }) out.add(old to "") }   // remembered by an older version
        return out
    }
    private fun store(l: List<Pair<String, String>>) {
        prefs.edit().putString("bts", JSONArray().apply { for (d in l.take(MAX_SAVED)) put(JSONObject().put("a", d.first).put("n", d.second)) }.toString()).remove("bt").apply()
    }
    private fun isOpen(address: String) = addrId[address]?.let { open.containsKey(it) } == true
    private fun savedJson() = JSONArray().apply { for (d in saved()) put(JSONObject().put("a", d.first).put("n", d.second).put("on", isOpen(d.first))) }

    /** Quietly tries the remembered devices that aren't connected, one at a time, while the app is on screen. */
    private val reconnect = object : Runnable {
        override fun run() {
            handler.removeCallbacks(this)
            if (!foreground || !started) return
            handler.postDelayed(this, RETRY_MS)
            if (scanning || status == "connecting" || status == "choose" || !hasBtPerms()) return
            val now = System.currentTimeMillis()
            if (pending != null && now - pendingAt < 25000) return
            val off = saved().map { it.first }.filter { !isOpen(it) }
            if (off.isEmpty()) { pending = null; return }
            val next = off[(off.indexOf(pending) + 1) % off.size]
            if (failed < MAX_FAILED / 2 && direct.add(next)) { pending = next; pendingAt = now; connectBt(next, true) }   // one straight try each time the app opens
            else look(off)
        }
    }
    private val direct = HashSet<String>()
    private var looking: BluetoothLeScanner? = null
    private var lookFor: Set<String> = emptySet()
    private val lookCb = object : ScanCallback() {
        override fun onScanResult(callbackType: Int, result: ScanResult) {
            val a = result.device.address
            if (looking == null || a !in lookFor || isOpen(a)) return
            stopLook(); pending = a; pendingAt = System.currentTimeMillis(); connectBt(a, true)
        }
    }
    /** listens for a few seconds whether a remembered device is switched on and near */
    @SuppressLint("MissingPermission")
    private fun look(addresses: List<String>) {
        if (looking != null || failed >= MAX_FAILED) return
        val sc = try { (act.getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager)?.adapter?.takeIf { it.isEnabled }?.bluetoothLeScanner } catch (e: Exception) { null } ?: return
        lookFor = addresses.toSet(); looking = sc
        try {
            sc.startScan(addresses.map { ScanFilter.Builder().setDeviceAddress(it).build() }, ScanSettings.Builder().setScanMode(ScanSettings.SCAN_MODE_BALANCED).build(), lookCb)
            handler.postDelayed(stopLookLater, LOOK_MS)
        } catch (e: Exception) { looking = null }
    }
    private val stopLookLater = Runnable { stopLook() }
    @SuppressLint("MissingPermission")
    private fun stopLook() {
        handler.removeCallbacks(stopLookLater)
        val sc = looking ?: return
        looking = null
        try { sc.stopScan(lookCb) } catch (e: Exception) {}
    }
    fun resume() { foreground = true; direct.clear(); if (started) handler.postDelayed(reconnect, 500) }
    fun pause() { foreground = false; handler.removeCallbacks(reconnect); stopLook() }

    /** Forgets a remembered Bluetooth device and disconnects it. */
    fun forget(address: String) {
        store(saved().filter { it.first != address })
        if (pending == address) pending = null
        addrId.remove(address)?.let { closeId(it) }
        setStatus(if (open.isEmpty()) "none" else "connected")
    }

    private fun setStatus(s: String) {
        status = s
        if (s != "choose") choices = JSONArray()
        val j = JSONObject.quote(statusJson())
        js("window.onFootStatus && window.onFootStatus($j)")
    }

    @Suppress("DEPRECATION")
    fun start() {
        if (started) return
        started = true
        val m = mm ?: run { setStatus("unsupported"); return }
        try { m.registerDeviceCallback(devices, handler) } catch (e: Exception) { android.util.Log.w("BrainJarFX", "midi", e) }
        for (info in m.devices) openInfo(info)
        handler.post(reconnect)   // the pedal and keyboard used before
    }

    private val devices = object : MidiManager.DeviceCallback() {
        override fun onDeviceAdded(info: MidiDeviceInfo) { openInfo(info) }
        override fun onDeviceRemoved(info: MidiDeviceInfo) { closeId(info.id) }
    }
    private fun openInfo(info: MidiDeviceInfo) {
        val m = mm ?: return
        if (info.outputPortCount == 0 || open.containsKey(info.id)) return
        if (info.type == MidiDeviceInfo.TYPE_BLUETOOTH) return // opened through connectBt()
        try { m.openDevice(info, { dev -> try { if (dev != null && hasInfo(dev)) attach(dev) } catch (e: Exception) { android.util.Log.w("BrainJarFX", "midi attach", e) } }, handler) } catch (e: Exception) { android.util.Log.w("BrainJarFX", "midi open", e) }
    }

    @Suppress("UNNECESSARY_SAFE_CALL", "SENSELESS_COMPARISON")
    private fun hasInfo(d: MidiDevice?): Boolean { val i: MidiDeviceInfo? = d?.info; return i != null }
    private fun attach(dev: MidiDevice) {
        val info = dev.info
        if (open.containsKey(info.id)) { try { dev.close() } catch (e: Exception) {} ; return }
        open[info.id] = dev
        val list = mutableListOf<MidiOutputPort>()
        for (i in 0 until info.outputPortCount) {
            val p = dev.openOutputPort(i) ?: continue
            p.connect(Parser())
            list.add(p)
        }
        ports[info.id] = list
        rename()
        setStatus(if (scanning) "scanning" else "connected")
    }

    private fun nameOf(info: MidiDeviceInfo) = info.properties.getString(MidiDeviceInfo.PROPERTY_NAME)
        ?: info.properties.getString(MidiDeviceInfo.PROPERTY_PRODUCT) ?: "MIDI device"
    private fun rename() { name = open.values.filter { hasInfo(it) }.map { nameOf(it.info) }.distinct().joinToString(" + ") }

    private fun closeId(id: Int) {
        ports.remove(id)?.forEach { try { it.close() } catch (e: Exception) {} }
        open.remove(id)?.let { try { it.close() } catch (e: Exception) {} }
        addrId.entries.removeAll { it.value == id }
        rename()
        if (scanning || status == "choose") return
        setStatus(if (open.isEmpty()) "none" else "connected")
    }

    fun close() {
        handler.removeCallbacksAndMessages(null); started = false
        try { mm?.unregisterDeviceCallback(devices) } catch (e: Exception) {}
        stopScan(); stopLook()
        for (id in open.keys.toList()) closeId(id)
    }

    /** Parses a MIDI byte stream (running status, real-time bytes) into channel messages. */
    private inner class Parser : MidiReceiver() {
        private var run = 0
        private val d = IntArray(2)
        private var n = 0
        override fun onSend(msg: ByteArray, offset: Int, count: Int, timestamp: Long) {
            for (k in offset until offset + count) {
                val b = msg[k].toInt() and 0xFF
                if (b >= 0xF8) continue
                if (b >= 0x80) { run = if (b < 0xF0) b else 0; n = 0; continue }
                if (run == 0) continue
                d[n++] = b
                val hi = run and 0xF0
                val need = if (hi == 0xC0 || hi == 0xD0) 1 else 2
                if (n >= need) {
                    val st = run; val a = d[0]; val c = if (need == 2) d[1] else 0
                    js("window.onFootMidi && window.onFootMidi($st,$a,$c)")
                    n = 0
                }
            }
        }
    }

    // ---------------- Bluetooth LE MIDI
    fun btPermissions(): Array<String> =
        if (Build.VERSION.SDK_INT >= 31) arrayOf(Manifest.permission.BLUETOOTH_SCAN, Manifest.permission.BLUETOOTH_CONNECT)
        else arrayOf(Manifest.permission.ACCESS_FINE_LOCATION)

    fun hasBtPerms(): Boolean = btPermissions().all { act.checkSelfPermission(it) == PackageManager.PERMISSION_GRANTED }

    /** Called from the page's Connect button. Asks for permission first if needed. */
    fun connect() {
        if (mm == null) { setStatus("unsupported"); return }
        if (!hasBtPerms()) { act.requestPermissions(btPermissions(), PERM_REQUEST); return }
        scan()
    }

    fun onPermissionResult(granted: Boolean) { if (granted) scan() else setStatus("noperm") }

    private class Found(val address: String, var name: String, var midi: Boolean, val bonded: Boolean)
    private val found = LinkedHashMap<String, Found>()

    @SuppressLint("MissingPermission")
    private fun scan() {
        val adapter = (act.getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager)?.adapter
        if (adapter == null) { setStatus("nobt"); return }
        if (!adapter.isEnabled) { setStatus("btoff"); return }
        val sc = adapter.bluetoothLeScanner ?: run { setStatus("btoff"); return }
        stopScan(); stopLook()
        found.clear()
        // pedals already paired in Android's Bluetooth settings stop advertising once connected
        try {
            for (d in adapter.bondedDevices) {
                val n = d.name ?: continue
                if (d.type == BluetoothDevice.DEVICE_TYPE_CLASSIC || isOpen(d.address)) continue
                found[d.address] = Found(d.address, n, false, true)
            }
        } catch (e: Exception) {}
        scanner = sc; scanning = true
        setStatus("scanning")
        // no filter: some pedals (e.g. M-VAVE Chocolate) don't put the MIDI service in their advertisement
        val settings = ScanSettings.Builder().setScanMode(ScanSettings.SCAN_MODE_LOW_LATENCY).build()
        try { sc.startScan(null, settings, scanCb) } catch (e: Exception) { scanning = false; setStatus("scanfail"); return }
        handler.postDelayed({ if (scanning) { stopScan(); decide() } }, SCAN_MS)
    }

    private val scanCb = object : ScanCallback() {
        @SuppressLint("MissingPermission")
        override fun onScanResult(callbackType: Int, result: ScanResult) {
            if (!scanning) return
            val rec = result.scanRecord
            val midi = rec?.serviceUuids?.any { it.uuid == MIDI_SERVICE } == true
            val n = rec?.deviceName ?: try { result.device.name } catch (e: Exception) { null }
            if (n == null && !midi) return
            if (isOpen(result.device.address)) return   // already connected: keep looking for the other one
            val f = found.getOrPut(result.device.address) { Found(result.device.address, n ?: "MIDI device", midi, false) }
            if (n != null) f.name = n
            if (midi) { f.midi = true; stopScan(); connectBt(result.device.address) } // a standard BLE-MIDI pedal: connect now
        }
        override fun onScanFailed(errorCode: Int) { scanning = false; setStatus("scanfail") }
    }

    /** After the scan: connect to the one obvious pedal, or let the user pick from the list. */
    private fun decide() {
        if (status != "scanning") return
        val likely = found.values.filter { it.midi || LIKELY.containsMatchIn(it.name) }
        if (likely.size == 1) { connectBt(likely[0].address); return }
        val list = (if (likely.isNotEmpty()) likely else found.values.toList()).take(12)
        if (list.isEmpty()) { setStatus(if (open.isEmpty()) "notfound" else "nomore"); return }
        choices = JSONArray().apply {
            for (f in list) put(JSONObject().put("a", f.address).put("n", f.name).put("m", f.midi).put("b", f.bonded))
        }
        setStatus("choose")
    }

    /** The user picked a device from the list. */
    fun connectTo(address: String) { stopScan(); connectBt(address) }

    @SuppressLint("MissingPermission")
    private fun stopScan() {
        if (!scanning) return
        scanning = false
        try { scanner?.stopScan(scanCb) } catch (e: Exception) {}
    }

    @SuppressLint("MissingPermission")
    private fun connectBt(address: String, quiet: Boolean = false) {
        val m = mm ?: return
        val adapter = (act.getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager)?.adapter ?: return
        if (!adapter.isEnabled) return
        val dev = try { adapter.getRemoteDevice(address) } catch (e: Exception) { return }
        if (isOpen(address)) { setStatus("connected"); return }
        if (!quiet) setStatus("connecting")
        try { m.openBluetoothDevice(dev, { got -> try {
            // one that drops off while it is being opened arrives without its details, which used to end the app
            val md = if (hasInfo(got)) got else { try { got?.close() } catch (e: Exception) {}; null }
            if (md == null) failed++
            if (pending == address) pendingAt = 0L
            if (md != null) {
                val l = saved()
                if (quiet && l.none { it.first == address }) { try { md.close() } catch (e: Exception) {}; return@openBluetoothDevice }   // forgotten meanwhile
                addrId[address] = md.info.id
                val n = nameOf(md.info)
                store(if (quiet) l.map { if (it.first == address) address to n else it } else listOf(address to n) + l.filter { it.first != address })
                attach(md)
            } else if (!quiet) setStatus(if (open.isEmpty()) "connectfail" else "nomore")
        } catch (e: Exception) { android.util.Log.w("BrainJarFX", "midi bluetooth opened", e); failed++ } }, handler) } catch (e: Exception) {   // the limit above, or Bluetooth switched off this moment
            android.util.Log.w("BrainJarFX", "midi bluetooth", e); failed = MAX_FAILED
            if (!quiet) setStatus(if (open.isEmpty()) "connectfail" else "nomore")
        }
    }
}
