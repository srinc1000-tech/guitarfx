package com.brainjar.fx

/** JNI entry points into the C++ audio engine (cpp/audio.cpp). */
object NativeEngine {
    init { System.loadLibrary("brainjar") }

    /** inputId: id of an external input device (wired jack / USB audio), 0 = none (never the phone's mic) */
    @JvmStatic external fun start(inputId: Int, outputId: Int): Boolean
    @JvmStatic external fun outputId(): Int
    @JvmStatic external fun hasInput(): Boolean
    @JvmStatic external fun stop()
    @JvmStatic external fun restartIfNeeded(): Boolean
    /** 0 fine, 1 the sound stopped, 2 the guitar input stopped delivering, 3 Android closed the stream, 4 not open */
    @JvmStatic external fun health(): Int
    @JvmStatic external fun reopen(inputId: Int, outputId: Int): Boolean
    /** how often the effects were emptied after a broken value */
    @JvmStatic external fun heals(): Int
    @JvmStatic external fun setParam(key: String, value: Double)
    @JvmStatic external fun command(cmd: Int)
    /** see audio.cpp for the layout */
    @JvmStatic external fun meters(): FloatArray
    @JvmStatic external fun pitch(): Float
    @JvmStatic external fun startRecording()
    @JvmStatic external fun stopRecording(path: String): Float
    @JvmStatic external fun exportLoop(path: String): Int
    @JvmStatic external fun kbLoad(sound: Int, ogg: ByteArray, notes: IntArray): Boolean
    @JvmStatic external fun drumLoad(ogg: ByteArray, hits: IntArray): Boolean
    @JvmStatic external fun drumLoaded(): Boolean
    @JvmStatic external fun namLoad(path: String, light: Boolean): String
    @JvmStatic external fun namInfo(): FloatArray
    @JvmStatic external fun kbLoaded(sound: Int): Boolean
    @JvmStatic external fun studioCmd(cmd: Int, arg: Int): Boolean
    @JvmStatic external fun studioDrums(pat: ByteArray, arr: ByteArray)
    @JvmStatic external fun studioPeaks(track: Int, from: Int): String
    @JvmStatic external fun studioSave(dir: String, all: Boolean): Int
    @JvmStatic external fun studioLoad(dir: String, sampleRate: Int): Int
    @JvmStatic external fun studioExport(path: String): Float
    /** the keys played during the last take, as JSON */
    @JvmStatic external fun studioNotes(): String
    @JvmStatic external fun studioPlayKeys(track: Int, data: IntArray, vols: FloatArray, keep: Boolean): Boolean
    /** one track alone (0..7) or the drums alone (8) */
    @JvmStatic external fun studioStem(path: String, only: Int): Float

    // must match enum Cmd in engine.hpp
    const val LOOP_MAIN = 1
    const val LOOP_STOP = 2
    const val LOOP_UNDO = 3
    const val LOOP_REDO = 4
    const val LOOP_CLEAR = 5
    const val METRO_RESET = 8
}
