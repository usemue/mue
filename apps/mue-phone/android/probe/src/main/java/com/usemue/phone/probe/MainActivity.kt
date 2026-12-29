package com.usemue.phone.probe

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Typeface
import android.os.Build
import android.os.Bundle
import android.text.InputType
import android.view.View
import android.view.WindowInsets
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.RadioButton
import android.widget.RadioGroup
import android.widget.ScrollView
import android.widget.TextView
import androidx.core.content.FileProvider

/** The probe's one screen. Every button logs to the CSV; the newest lines show at the bottom, newest first. */
class MainActivity : Activity() {
    private lateinit var status: TextView
    private lateinit var tail: TextView
    private lateinit var threshold: EditText
    private lateinit var earbudMic: RadioButton
    private lateinit var note: EditText
    private val refresh: () -> Unit = { render() }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val col = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        fun header(text: String) = col.addView(TextView(this).apply {
            this.text = text
            setTypeface(typeface, Typeface.BOLD)
            setPadding(0, dp(16), 0, dp(4))
        })
        fun button(text: String, onClick: () -> Unit) = col.addView(Button(this).apply {
            this.text = text
            isAllCaps = false
            setOnClickListener { onClick() }
        })
        fun probe(action: String? = null, extras: Intent.() -> Unit = {}) = ProbeService.send(this, action, extras)

        status = TextView(this)
        col.addView(status)
        button("Start test service") { probe() }
        button("Stop test service") { stopService(Intent(this, ProbeService::class.java)) }

        header("1. Keys: tap the earbuds in each state")
        button("Playing (tone over Bluetooth)") { probe(ProbeService.ACTION_KEYS) { putExtra(ProbeService.EXTRA_STATE, "playing") } }
        button("Idle (paused, service running)") { probe(ProbeService.ACTION_KEYS) { putExtra(ProbeService.EXTRA_STATE, "idle") } }
        button("Earbud mic open") { probe(ProbeService.ACTION_KEYS) { putExtra(ProbeService.EXTRA_STATE, "mic_open") } }
        button("Keys off") { probe(ProbeService.ACTION_KEYS) { putExtra(ProbeService.EXTRA_STATE, "off") } }

        header("2. Route switch")
        button("Route switch ×10 (about 1 min)") { probe(ProbeService.ACTION_ROUTE) }

        header("3. Voice detection (Silero)")
        val mics = RadioGroup(this).apply { orientation = RadioGroup.HORIZONTAL }
        earbudMic = RadioButton(this).apply { text = "Earbud mic"; id = View.generateViewId() }
        val phoneMic = RadioButton(this).apply { text = "Phone mic"; id = View.generateViewId() }
        mics.addView(earbudMic)
        mics.addView(phoneMic)
        mics.check(earbudMic.id)
        col.addView(mics)
        threshold = EditText(this).apply {
            hint = "Threshold (0.1–0.9)"
            setText("0.5")
            inputType = InputType.TYPE_CLASS_NUMBER or InputType.TYPE_NUMBER_FLAG_DECIMAL
        }
        col.addView(threshold)
        fun vad(mode: String) = probe(ProbeService.ACTION_VAD) {
            putExtra(ProbeService.EXTRA_MIC, if (earbudMic.isChecked) "earbud" else "phone")
            putExtra(ProbeService.EXTRA_THRESHOLD, (threshold.text.toString().toFloatOrNull() ?: 0.5f).coerceIn(0.05f, 0.95f))
            putExtra(ProbeService.EXTRA_MODE, mode)
        }
        button("Sentence test (beep, say one sentence, stop; 10 s)") { vad("sentence") }
        button("Silence / walking test (30 s, don't speak)") { vad("silence") }

        header("4. Earbud answer (lock the screen right after tapping)")
        button("Ring in 10 s: Core-Telecom") { RingReceiver.schedule(this, CallService.PATH_CORE_TELECOM) }
        button("Ring in 10 s: ConnectionService") { RingReceiver.schedule(this, CallService.PATH_CONNECTION_SERVICE) }

        header("Notes and log")
        note = EditText(this).apply { hint = "Note, e.g. \"outside, windy\"" }
        col.addView(note)
        button("Add note to log") {
            val text = note.text.toString().trim()
            if (text.isNotEmpty()) {
                ProbeLog.log("note", "note", detail = text)
                note.setText("")
            }
        }
        button("Share log (CSV)") { share() }
        button("Clear log") {
            AlertDialog.Builder(this).setMessage("Delete the whole log?")
                .setPositiveButton("Delete") { _, _ -> ProbeLog.clear() }
                .setNegativeButton("Keep", null).show()
        }
        tail = TextView(this).apply {
            typeface = Typeface.MONOSPACE
            textSize = 11f
            setPadding(0, dp(12), 0, 0)
        }
        col.addView(tail)

        val root = ScrollView(this).apply { addView(col) }
        root.setOnApplyWindowInsetsListener { v, insets ->
            val b = insets.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.ime())
            v.setPadding(b.left + dp(16), b.top + dp(8), b.right + dp(16), b.bottom + dp(8))
            insets
        }
        setContentView(root)
        askPermissions()
    }

    override fun onStart() {
        super.onStart()
        ProbeLog.addListener(refresh)
        render()
    }

    override fun onStop() {
        ProbeLog.removeListener(refresh)
        super.onStop()
    }

    private fun render() {
        status.text = "Service: ${if (ProbeService.running) "running" else "stopped"} · ${Build.MODEL}, Android ${Build.VERSION.RELEASE}"
        tail.text = ProbeLog.tailText()
    }

    private fun askPermissions() {
        val wanted = buildList {
            add(Manifest.permission.RECORD_AUDIO)
            add(Manifest.permission.BLUETOOTH_CONNECT)
            if (Build.VERSION.SDK_INT >= 33) add(Manifest.permission.POST_NOTIFICATIONS)
        }.filter { checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED }
        if (wanted.isNotEmpty()) requestPermissions(wanted.toTypedArray(), 1)
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        permissions.forEachIndexed { i, p ->
            ProbeLog.log("app", "permission", action = p.substringAfterLast('.'), value = if (grantResults.getOrNull(i) == PackageManager.PERMISSION_GRANTED) 1.0 else 0.0)
        }
    }

    private fun share() {
        val uri = FileProvider.getUriForFile(this, "$packageName.files", ProbeLog.file())
        val send = Intent(Intent.ACTION_SEND)
            .setType("text/csv")
            .putExtra(Intent.EXTRA_STREAM, uri)
            .putExtra(Intent.EXTRA_SUBJECT, "Mue probe log")
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        startActivity(Intent.createChooser(send, "Share the probe log"))
    }

    private fun dp(v: Int) = (v * resources.displayMetrics.density).toInt()
}
