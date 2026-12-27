package com.lobotone.graph
import android.app.*
import android.content.Intent
import android.media.*
import android.media.session.*
import android.os.IBinder
import android.util.Log
/** Stands in for Spotify in the emulator test. */
class FakeMusic : Service() {
    private lateinit var t: AudioTrack; private lateinit var s: MediaSession
    override fun onBind(i: Intent?): IBinder? = null
    private fun st(p: Boolean) = s.setPlaybackState(PlaybackState.Builder().setActions(PlaybackState.ACTION_PLAY or PlaybackState.ACTION_PAUSE or PlaybackState.ACTION_PLAY_PAUSE or PlaybackState.ACTION_SKIP_TO_NEXT or PlaybackState.ACTION_SKIP_TO_PREVIOUS).setState(if (p) PlaybackState.STATE_PLAYING else PlaybackState.STATE_PAUSED, 0, 1f).build())
    override fun onStartCommand(i: Intent?, f: Int, id: Int): Int {
        getSystemService(NotificationManager::class.java).createNotificationChannel(NotificationChannel("m", "m", NotificationManager.IMPORTANCE_LOW))
        startForeground(1, Notification.Builder(this, "m").setSmallIcon(android.R.drawable.ic_media_play).build())
        val at = AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA).setContentType(AudioAttributes.CONTENT_TYPE_MUSIC).build()
        val r = getSystemService(AudioManager::class.java).requestAudioFocus(AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN).setAudioAttributes(at).setOnAudioFocusChangeListener { Log.i("FakeMusic", "FOCUS CHANGE $it") }.build())
        val n = 48000; t = AudioTrack(at, AudioFormat.Builder().setSampleRate(n).setEncoding(AudioFormat.ENCODING_PCM_16BIT).setChannelMask(AudioFormat.CHANNEL_OUT_MONO).build(), n * 2, AudioTrack.MODE_STATIC, 0)
        t.write(ShortArray(n) { (3000 * Math.sin(it * 0.0576)).toInt().toShort() }, 0, n); t.setLoopPoints(0, n, -1); t.play()
        s = MediaSession(this, "fake"); s.setCallback(object : MediaSession.Callback() {
            override fun onPlay() { Log.i("FakeMusic", "KEY play"); t.play(); st(true) }; override fun onPause() { Log.i("FakeMusic", "KEY pause"); t.pause(); st(false) }
            override fun onSkipToNext() { Log.i("FakeMusic", "KEY next") }; override fun onSkipToPrevious() { Log.i("FakeMusic", "KEY prev") } })
        st(true); s.isActive = true; Log.i("FakeMusic", "started focus=$r"); return START_NOT_STICKY
    }
}
