package com.usemue.phone.probe

import android.Manifest
import android.annotation.SuppressLint
import android.bluetooth.BluetoothA2dp
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothHeadset
import android.bluetooth.BluetoothManager
import android.bluetooth.BluetoothProfile
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.media.AudioManager
import androidx.core.content.ContextCompat
import androidx.core.content.IntentCompat
import java.util.concurrent.Executor

/**
 * Logs what the Bluetooth stack does while the probe runs: A2DP playing or not, the hands-free (SCO)
 * audio link up or down, and the communication device. A tap that hangs up the earbud mic shows here.
 */
@SuppressLint("MissingPermission")
class BtWatch(private val context: Context, private val audio: AudioManager, private val executor: Executor) {
    private var a2dp: BluetoothA2dp? = null
    private val allowed =
        context.checkSelfPermission(Manifest.permission.BLUETOOTH_CONNECT) == PackageManager.PERMISSION_GRANTED

    /** Uptime of the last "hands-free audio connected", or 0. */
    @Volatile var scoConnectedAt = 0L
        private set

    private val receiver = object : BroadcastReceiver() {
        override fun onReceive(c: Context, i: Intent) {
            val dev = IntentCompat.getParcelableExtra(i, BluetoothDevice.EXTRA_DEVICE, BluetoothDevice::class.java)?.name ?: ""
            val state = i.getIntExtra(BluetoothProfile.EXTRA_STATE, -1)
            when (i.action) {
                BluetoothA2dp.ACTION_PLAYING_STATE_CHANGED -> ProbeLog.log(
                    "bt", if (state == BluetoothA2dp.STATE_PLAYING) "a2dp_playing" else "a2dp_not_playing", detail = dev,
                )
                BluetoothHeadset.ACTION_AUDIO_STATE_CHANGED -> {
                    val name = when (state) {
                        BluetoothHeadset.STATE_AUDIO_CONNECTED -> "sco_connected".also { scoConnectedAt = now() }
                        BluetoothHeadset.STATE_AUDIO_CONNECTING -> "sco_connecting"
                        else -> "sco_disconnected"
                    }
                    ProbeLog.log("bt", name, detail = dev)
                }
            }
        }
    }

    private val commListener = AudioManager.OnCommunicationDeviceChangedListener {
        ProbeLog.log("bt", "comm_device", detail = describe(it))
    }

    fun start() {
        audio.addOnCommunicationDeviceChangedListener(executor, commListener)
        if (!allowed) {
            ProbeLog.log("bt", "no_bluetooth_permission", detail = "A2DP and SCO states will not be logged")
            return
        }
        val filter = IntentFilter().apply {
            addAction(BluetoothA2dp.ACTION_PLAYING_STATE_CHANGED)
            addAction(BluetoothHeadset.ACTION_AUDIO_STATE_CHANGED)
        }
        // Protected system broadcasts sent by the Bluetooth app, so they must be receivable from outside.
        ContextCompat.registerReceiver(context, receiver, filter, ContextCompat.RECEIVER_EXPORTED)
        context.getSystemService(BluetoothManager::class.java)?.adapter?.getProfileProxy(
            context,
            object : BluetoothProfile.ServiceListener {
                override fun onServiceConnected(profile: Int, proxy: BluetoothProfile) {
                    a2dp = proxy as BluetoothA2dp
                    ProbeLog.log("bt", "a2dp_devices", detail = proxy.connectedDevices.joinToString(";") { it.name ?: "?" })
                }
                override fun onServiceDisconnected(profile: Int) { a2dp = null }
            },
            BluetoothProfile.A2DP,
        )
    }

    /** True or false when known; null without the permission or an A2DP device (e.g. LE Audio only). */
    fun a2dpPlaying(): Boolean? {
        val p = a2dp ?: return null
        val devices = p.connectedDevices
        if (devices.isEmpty()) return null
        return devices.any { p.isA2dpPlaying(it) }
    }

    fun stop() {
        audio.removeOnCommunicationDeviceChangedListener(commListener)
        if (allowed) {
            runCatching { context.unregisterReceiver(receiver) }
            a2dp?.let { context.getSystemService(BluetoothManager::class.java)?.adapter?.closeProfileProxy(BluetoothProfile.A2DP, it) }
        }
        a2dp = null
    }
}
