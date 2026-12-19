package com.brainjar.fx

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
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
import org.json.JSONObject
import java.util.UUID

/**
 * Foot controllers: USB MIDI (opened automatically when plugged in) and Bluetooth LE MIDI
 * (found with a scan for the standard BLE-MIDI service, then opened through MidiManager).
 * Incoming channel messages are handed to the page as onFootMidi(status, data1, data2);
 * the page decides what each footswitch does.
 */
class FootMidi(private val act: Activity, private val js: (String) -> Unit) {
    companion object {
        val MIDI_SERVICE: UUID = UUID.fromString("03B80E5A-EDE8-4B33-A751-6CE34EC4C700")
        const val SCAN_MS = 12000L
        const val PERM_REQUEST = 2
    }

    private val mm: MidiManager? = act.getSystemService(Context.MIDI_SERVICE) as? MidiManager
    private val handler = Handler(Looper.getMainLooper())
    private val open = HashMap<Int, MidiDevice>()
    private val ports = HashMap<Int, MutableList<MidiOutputPort>>()
    private val prefs = act.getSharedPreferences("foot", Context.MODE_PRIVATE)
    @Volatile private var status = "none"
    @Volatile private var name = ""
    private var scanning = false
    private var scanner: BluetoothLeScanner? = null
    private var started = false

    fun statusJson(): String = JSONObject().put("status", status).put("name", name).toString()

    private fun setStatus(s: String) {
        status = s
        val j = JSONObject.quote(statusJson())
        js("window.onFootStatus && window.onFootStatus($j)")
    }

    @Suppress("DEPRECATION")
    fun start() {
        if (started) return
        started = true
        val m = mm ?: run { setStatus("unsupported"); return }
        m.registerDeviceCallback(object : MidiManager.DeviceCallback() {
            override fun onDeviceAdded(info: MidiDeviceInfo) { openInfo(info) }
            override fun onDeviceRemoved(info: MidiDeviceInfo) { closeId(info.id) }
        }, handler)
        for (info in m.devices) openInfo(info)
        // reconnect the last Bluetooth pedal used, if we are allowed to
        val last = prefs.getString("bt", null)
        if (last != null && hasBtPerms()) connectBt(last)
    }

    private fun openInfo(info: MidiDeviceInfo) {
        val m = mm ?: return
        if (info.outputPortCount == 0 || open.containsKey(info.id)) return
        if (info.type == MidiDeviceInfo.TYPE_BLUETOOTH) return // opened through connectBt()
        m.openDevice(info, { dev -> if (dev != null) attach(dev) }, handler)
    }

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
        name = info.properties.getString(MidiDeviceInfo.PROPERTY_NAME)
            ?: info.properties.getString(MidiDeviceInfo.PROPERTY_PRODUCT) ?: "MIDI pedal"
        setStatus("connected")
    }

    private fun closeId(id: Int) {
        ports.remove(id)?.forEach { try { it.close() } catch (e: Exception) {} }
        open.remove(id)?.let { try { it.close() } catch (e: Exception) {} }
        if (open.isEmpty()) { name = ""; setStatus("none") }
    }

    fun close() {
        stopScan()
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

    @SuppressLint("MissingPermission")
    private fun scan() {
        val adapter = (act.getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager)?.adapter
        if (adapter == null) { setStatus("nobt"); return }
        if (!adapter.isEnabled) { setStatus("btoff"); return }
        val sc = adapter.bluetoothLeScanner ?: run { setStatus("btoff"); return }
        stopScan()
        scanner = sc; scanning = true
        setStatus("scanning")
        val filters = listOf(ScanFilter.Builder().setServiceUuid(ParcelUuid(MIDI_SERVICE)).build())
        val settings = ScanSettings.Builder().setScanMode(ScanSettings.SCAN_MODE_LOW_LATENCY).build()
        try { sc.startScan(filters, settings, scanCb) } catch (e: Exception) { scanning = false; setStatus("scanfail"); return }
        handler.postDelayed({
            if (scanning) { stopScan(); if (status == "scanning") setStatus(if (open.isEmpty()) "notfound" else "connected") }
        }, SCAN_MS)
    }

    private val scanCb = object : ScanCallback() {
        override fun onScanResult(callbackType: Int, result: ScanResult) {
            if (!scanning) return
            stopScan()
            connectBt(result.device.address)
        }
        override fun onScanFailed(errorCode: Int) { scanning = false; setStatus("scanfail") }
    }

    @SuppressLint("MissingPermission")
    private fun stopScan() {
        if (!scanning) return
        scanning = false
        try { scanner?.stopScan(scanCb) } catch (e: Exception) {}
    }

    @SuppressLint("MissingPermission")
    private fun connectBt(address: String) {
        val m = mm ?: return
        val adapter = (act.getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager)?.adapter ?: return
        if (!adapter.isEnabled) return
        val dev = try { adapter.getRemoteDevice(address) } catch (e: Exception) { return }
        setStatus("connecting")
        m.openBluetoothDevice(dev, { md ->
            if (md != null) { prefs.edit().putString("bt", address).apply(); attach(md) }
            else setStatus(if (open.isEmpty()) "notfound" else "connected")
        }, handler)
    }
}
