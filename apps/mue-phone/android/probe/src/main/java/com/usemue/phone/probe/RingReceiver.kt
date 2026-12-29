package com.usemue.phone.probe

import android.app.AlarmManager
import android.app.KeyguardManager
import android.app.PendingIntent
import android.content.ActivityNotFoundException
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.PowerManager
import android.os.SystemClock
import android.provider.Settings
import android.widget.Toast

/**
 * The ring test's stand-in for a push. Like a high-priority FCM message, an exact alarm lets the app start a
 * foreground service from the background but gives it no microphone access, which is the case to measure.
 */
class RingReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val path = intent.getStringExtra(CallService.EXTRA_PATH) ?: CallService.PATH_CORE_TELECOM
        ProbeLog.log("ring", "alarm_fired", state = path, detail = screen(context))
        try {
            context.startForegroundService(
                Intent(context, CallService::class.java).setAction(CallService.ACTION_RING).putExtra(CallService.EXTRA_PATH, path),
            )
        } catch (e: Exception) {
            ProbeLog.log("ring", "service_start_failed", state = path, detail = "${e.javaClass.simpleName}: ${e.message}")
        }
    }

    companion object {
        const val DELAY_MS = 10_000L

        fun screen(context: Context): String {
            val interactive = context.getSystemService(PowerManager::class.java).isInteractive
            val locked = context.getSystemService(KeyguardManager::class.java).isKeyguardLocked
            return "screen_on=$interactive locked=$locked" + if (interactive || !locked) " (NOT a screen-off test)" else ""
        }

        /**
         * Stops the probe service (so nothing holds the mic), then rings [path] in 10 s. Without exact-alarm access
         * (API 31/32 with "Alarms & reminders" off) it logs that, opens the setting and rings nothing.
         */
        fun schedule(context: Context, path: String) {
            val am = context.getSystemService(AlarmManager::class.java)
            if (!am.canScheduleExactAlarms()) {
                denied(context, path, "canScheduleExactAlarms=false")
                return
            }
            context.stopService(Intent(context, ProbeService::class.java))
            val pi = PendingIntent.getBroadcast(
                context, 0, Intent(context, RingReceiver::class.java).putExtra(CallService.EXTRA_PATH, path),
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
            )
            try {
                am.setExactAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, SystemClock.elapsedRealtime() + DELAY_MS, pi)
            } catch (e: SecurityException) {
                // The access was revoked between the check and the call.
                denied(context, path, "SecurityException: ${e.message}")
                return
            }
            ProbeLog.log("ring", "scheduled", state = path, ms = DELAY_MS, detail = "exact_alarms=true")
        }

        private fun denied(context: Context, path: String, detail: String) {
            ProbeLog.log("ring", "exact_alarm_denied", state = path, detail = detail)
            Toast.makeText(context, "Allow \"Alarms & reminders\" for Mue probe, then tap Ring again.", Toast.LENGTH_LONG).show()
            try {
                context.startActivity(
                    Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM, Uri.parse("package:${context.packageName}")),
                )
            } catch (e: ActivityNotFoundException) {
                ProbeLog.log("ring", "exact_alarm_settings_missing", state = path, detail = e.message ?: "")
            }
        }
    }
}
