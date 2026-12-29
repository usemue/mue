package com.usemue.phone.probe

import android.app.Application
import android.app.NotificationChannel
import android.app.NotificationManager
import android.media.AudioAttributes
import android.media.RingtoneManager
import android.os.Build

class ProbeApp : Application() {
    override fun onCreate() {
        super.onCreate()
        ProbeLog.init(this)
        val version = packageManager.getPackageInfo(packageName, 0).versionName
        ProbeLog.log(
            "app", "process_start",
            detail = "${Build.MANUFACTURER} ${Build.MODEL} (${Build.DEVICE}); Android ${Build.VERSION.RELEASE} " +
                "SDK ${Build.VERSION.SDK_INT}; patch ${Build.VERSION.SECURITY_PATCH}; probe $version",
        )
        val nm = getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel(CH_PROBE, "Probe running", NotificationManager.IMPORTANCE_LOW))
        nm.createNotificationChannel(
            NotificationChannel(CH_RING, "Test calls ringing", NotificationManager.IMPORTANCE_HIGH).apply {
                setSound(
                    RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE),
                    AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE).build(),
                )
            },
        )
        nm.createNotificationChannel(NotificationChannel(CH_CALL, "Test call in progress", NotificationManager.IMPORTANCE_DEFAULT).apply { setSound(null, null) })
    }

    companion object {
        const val CH_PROBE = "probe"
        const val CH_RING = "ring"
        const val CH_CALL = "call"
    }
}
