package com.usemue.phone.probe

import android.content.ComponentName
import android.content.Context
import android.net.Uri
import android.telecom.Connection
import android.telecom.ConnectionRequest
import android.telecom.ConnectionService
import android.telecom.DisconnectCause
import android.telecom.PhoneAccount
import android.telecom.PhoneAccountHandle
import android.telecom.TelecomManager

/** The fallback path: a hand-rolled self-managed ConnectionService, which Telecom binds while the call lives. */
class ProbeConnectionService : ConnectionService() {
    override fun onCreateIncomingConnection(account: PhoneAccountHandle?, request: ConnectionRequest?): Connection {
        val c = ProbeConnection()
        c.connectionProperties = Connection.PROPERTY_SELF_MANAGED
        c.setAudioModeIsVoip(true)
        c.setAddress(Uri.parse("mue:probe"), TelecomManager.PRESENTATION_ALLOWED)
        c.setCallerDisplayName("Mue", TelecomManager.PRESENTATION_ALLOWED)
        c.setRinging()
        CallService.instance?.connection = c
        ProbeLog.log("ring", "cs_connection_created")
        return c
    }

    override fun onCreateIncomingConnectionFailed(account: PhoneAccountHandle?, request: ConnectionRequest?) {
        ProbeLog.log("ring", "cs_connection_failed")
        CallService.instance?.ended("cs_connection_failed")
    }

    companion object {
        fun handle(context: Context) =
            PhoneAccountHandle(ComponentName(context, ProbeConnectionService::class.java), "mue-probe")

        fun register(context: Context) {
            val account = PhoneAccount.builder(handle(context), "Mue probe")
                .setCapabilities(PhoneAccount.CAPABILITY_SELF_MANAGED)
                .build()
            context.getSystemService(TelecomManager::class.java).registerPhoneAccount(account)
        }
    }
}

class ProbeConnection : Connection() {
    override fun onShowIncomingCallUi() = ProbeLog.log("ring", "cs_show_incoming_ui")

    override fun onAnswer() {
        setActive()
        CallService.instance?.onAnswered("telecom_onAnswer")
    }

    override fun onAnswer(videoState: Int) = onAnswer()

    override fun onReject() = end(DisconnectCause.REJECTED, "telecom_onReject")

    override fun onDisconnect() = end(DisconnectCause.LOCAL, "telecom_onDisconnect")

    override fun onAbort() = end(DisconnectCause.LOCAL, "telecom_onAbort")

    fun end(code: Int, why: String) {
        if (state == STATE_DISCONNECTED) return
        setDisconnected(DisconnectCause(code))
        destroy()
        CallService.instance?.ended(why)
    }
}
