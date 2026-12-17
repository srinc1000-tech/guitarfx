package com.brainjar.fx

/** JNI entry points into the C++ audio engine (cpp/audio.cpp). */
object NativeEngine {
    init { System.loadLibrary("brainjar") }

    @JvmStatic external fun start(): Boolean
    @JvmStatic external fun stop()
    @JvmStatic external fun restartIfNeeded(): Boolean
    @JvmStatic external fun setParam(key: String, value: Double)
    @JvmStatic external fun command(cmd: Int)
    /** see audio.cpp for the layout */
    @JvmStatic external fun meters(): FloatArray
    @JvmStatic external fun pitch(): Float
    @JvmStatic external fun startRecording()
    @JvmStatic external fun stopRecording(path: String): Float
    @JvmStatic external fun exportLoop(path: String): Int

    // must match enum Cmd in engine.hpp
    const val LOOP_MAIN = 1
    const val LOOP_STOP = 2
    const val LOOP_UNDO = 3
    const val LOOP_REDO = 4
    const val LOOP_CLEAR = 5
    const val METRO_RESET = 8
}
