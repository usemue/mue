package com.usemue.phone.probe

import android.annotation.SuppressLint
import android.app.Notification
import android.app.PendingIntent
import android.app.Person
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.media.AudioManager
import android.media.MediaRecorder
import android.net.Uri
import android.os.Bundle
import android.os.IBinder
import android.telecom.DisconnectCause
import android.telecom.TelecomManager
import androidx.core.telecom.CallAttributesCompat
import androidx.core.telecom.CallControlResult
import androidx.core.telecom.CallControlScope
import androidx.core.telecom.CallsManager
import com.usemue.phone.probe.core.Signal
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/**
 * The incoming test call. It starts as a phoneCall foreground service (no mic), rings through Core-Telecom or
 * the self-managed ConnectionService, and on answer tries to get the mic: the earbud-answer question.
 */
@SuppressLint("MissingPermission")
class CallService : Service() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private var path = PATH_CORE_TELECOM
    private var callScope: CallControlScope? = null
    var connection: ProbeConnection? = null
    @Volatile private var answered = false
    @Volatile private var done = false

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        instance = this
    }

    override fun onDestroy() {
        instance = null
        scope.cancel()
        super.onDestroy()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_RING -> {
                path = intent.getStringExtra(EXTRA_PATH) ?: PATH_CORE_TELECOM
                try {
                    startForeground(NOTIFICATION_ID, ringing(), ServiceInfo.FOREGROUND_SERVICE_TYPE_PHONE_CALL)
                } catch (e: Exception) {
                    ProbeLog.log("ring", "fgs_phone_call_failed", state = path, detail = "${e.javaClass.simpleName}: ${e.message}")
                    stopSelf()
                    return START_NOT_STICKY
                }
                ring()
            }
            ACTION_ANSWER -> answerFromNotification()
            ACTION_DECLINE -> hangUp(DisconnectCause.REJECTED, "notification_decline")
            ACTION_HANG_UP -> hangUp(DisconnectCause.LOCAL, "notification_hang_up")
        }
        return START_NOT_STICKY
    }

    private fun ring() {
        ProbeLog.log("ring", "ringing", state = path, detail = RingReceiver.screen(this))
        if (path == PATH_CORE_TELECOM) {
            scope.launch {
                try {
                    val cm = CallsManager(this@CallService)
                    cm.registerAppWithTelecom(CallsManager.CAPABILITY_BASELINE)
                    cm.addCall(
                        CallAttributesCompat("Mue", Uri.parse("mue:probe"), CallAttributesCompat.DIRECTION_INCOMING),
                        onAnswer = { onAnswered("telecom_onAnswer") },
                        onDisconnect = { cause -> ended("telecom_onDisconnect ${cause.reason ?: cause.code}") },
                        onSetActive = { ProbeLog.log("ring", "telecom_onSetActive", state = path) },
                        onSetInactive = { ProbeLog.log("ring", "telecom_onSetInactive", state = path) },
                    ) {
                        callScope = this
                        ProbeLog.log("ring", "call_added", state = path)
                        launch { currentCallEndpoint.collect { ProbeLog.log("ring", "endpoint", state = path, detail = it.toString()) } }
                    }
                } catch (e: Exception) {
                    if (e is kotlinx.coroutines.CancellationException) throw e
                    ProbeLog.log("ring", "add_call_failed", state = path, detail = "${e.javaClass.simpleName}: ${e.message}")
                    ended("add_call_failed")
                }
            }
        } else {
            try {
                ProbeConnectionService.register(this)
                getSystemService(TelecomManager::class.java).addNewIncomingCall(ProbeConnectionService.handle(this), Bundle())
                ProbeLog.log("ring", "cs_incoming_requested", state = path)
            } catch (e: Exception) {
                ProbeLog.log("ring", "cs_add_failed", state = path, detail = "${e.javaClass.simpleName}: ${e.message}")
                ended("cs_add_failed")
                return
            }
        }
        scope.launch {
            delay(RING_TIMEOUT_MS)
            if (!answered && !done) hangUp(DisconnectCause.MISSED, "not answered in ${RING_TIMEOUT_MS / 1000} s")
        }
    }

    private fun answerFromNotification() {
        ProbeLog.log("ring", "notification_answer_tapped", state = path)
        if (path == PATH_CORE_TELECOM) {
            scope.launch {
                val r = callScope?.answer(CallAttributesCompat.CALL_TYPE_AUDIO_CALL)
                ProbeLog.log("ring", "answer_result", state = path, detail = r.toString())
                if (r is CallControlResult.Success) onAnswered("notification")
            }
        } else {
            connection?.setActive()
            onAnswered("notification")
        }
    }

    /** Called once, however the member answered. [source] says how: telecom_onAnswer (earbuds/system) or notification. */
    fun onAnswered(source: String) {
        if (answered) return
        answered = true
        ProbeLog.log("ring", "answered", state = path, detail = "by=$source ${RingReceiver.screen(this)}")
        getSystemService(android.app.NotificationManager::class.java).notify(NOTIFICATION_ID, ongoing())
        scope.launch(Dispatchers.IO) { micCheck(source) }
    }

    private suspend fun micCheck(source: String) {
        var fgsMic = true
        try {
            startForeground(
                NOTIFICATION_ID, ongoing(),
                ServiceInfo.FOREGROUND_SERVICE_TYPE_PHONE_CALL or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE,
            )
            ProbeLog.log("ring", "fgs_mic_upgrade", state = path, value = 1.0)
        } catch (e: Exception) {
            fgsMic = false
            ProbeLog.log("ring", "fgs_mic_upgrade", state = path, value = 0.0, detail = "${e.javaClass.simpleName}: ${e.message}")
        }
        val audio = getSystemService(AudioManager::class.java)
        val t0 = now()
        var first: Long? = null
        var peak = 0
        var silenced: Boolean? = null
        var routed = "none"
        try {
            val rec = openRecorder(MediaRecorder.AudioSource.VOICE_COMMUNICATION)
            try {
                rec.startRecording()
                val buf = ShortArray(320)
                while (now() - t0 < 3000) {
                    val n = rec.read(buf, 0, buf.size)
                    if (n > 0) peak = maxOf(peak, Signal.peak(buf, n))
                    if (first == null && n > 0 && Signal.isNonSilent(buf, n)) first = now() - t0
                    if (silenced == null) {
                        silenced = audio.activeRecordingConfigurations
                            .firstOrNull { it.clientAudioSessionId == rec.audioSessionId }?.isClientSilenced
                    }
                }
                routed = describe(rec.routedDevice)
            } finally {
                rec.release()
            }
        } catch (e: Exception) {
            ProbeLog.log("ring", "record_failed", state = path, detail = "${e.javaClass.simpleName}: ${e.message}")
        }
        ProbeLog.log(
            "ring", "mic_check", state = path, ms = first, value = peak.toDouble(),
            detail = "result=${if (first != null) "LIVE" else "SILENT"} answered_by=$source fgs_mic=$fgsMic " +
                "client_silenced=${silenced ?: "-"} routed=$routed",
        )
        ProbeLog.log("ring", "waiting_for_hang_up", state = path, detail = "hang up from the earbuds now; ends by itself in ${HOLD_MS / 1000} s")
        delay(HOLD_MS)
        if (!done) hangUp(DisconnectCause.LOCAL, "held ${HOLD_MS / 1000} s")
    }

    private fun hangUp(code: Int, why: String) {
        if (done) return
        if (path == PATH_CORE_TELECOM) {
            scope.launch {
                val r = callScope?.disconnect(DisconnectCause(code))
                ProbeLog.log("ring", "disconnect_result", state = path, detail = r.toString())
                ended(why)
            }
        } else {
            val c = connection
            if (c != null) c.end(code, why) else ended(why)
        }
    }

    /** The call is over (any side). Logs once and stops the service. */
    fun ended(why: String) {
        if (done) return
        done = true
        ProbeLog.log("ring", "ended", state = path, detail = "$why answered=$answered")
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    private val caller get() = Person.Builder().setName("Mue (test call)").setImportant(true).build()

    private fun pi(action: String, code: Int) = PendingIntent.getService(
        this, code, Intent(this, CallService::class.java).setAction(action), PendingIntent.FLAG_IMMUTABLE,
    )

    private fun ringing(): Notification = Notification.Builder(this, ProbeApp.CH_RING)
        .setSmallIcon(android.R.drawable.sym_call_incoming)
        .setCategory(Notification.CATEGORY_CALL)
        .setOngoing(true)
        .setStyle(Notification.CallStyle.forIncomingCall(caller, pi(ACTION_DECLINE, 2), pi(ACTION_ANSWER, 1)))
        .build()
        .apply { flags = flags or Notification.FLAG_INSISTENT } // ring until answered

    private fun ongoing(): Notification = Notification.Builder(this, ProbeApp.CH_CALL)
        .setSmallIcon(android.R.drawable.sym_action_call)
        .setCategory(Notification.CATEGORY_CALL)
        .setOngoing(true)
        .setStyle(Notification.CallStyle.forOngoingCall(caller, pi(ACTION_HANG_UP, 3)))
        .build()

    companion object {
        const val NOTIFICATION_ID = 2
        const val RING_TIMEOUT_MS = 30_000L
        const val HOLD_MS = 15_000L
        const val ACTION_RING = "ring"
        const val ACTION_ANSWER = "answer"
        const val ACTION_DECLINE = "decline"
        const val ACTION_HANG_UP = "hang_up"
        const val EXTRA_PATH = "path"
        const val PATH_CORE_TELECOM = "core_telecom"
        const val PATH_CONNECTION_SERVICE = "connection_service"

        @Volatile var instance: CallService? = null
            private set
    }
}
