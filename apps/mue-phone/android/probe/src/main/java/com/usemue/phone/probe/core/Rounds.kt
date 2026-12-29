package com.usemue.phone.probe.core

data class RoundSummary(val ok: Int, val failed: Int, val minMs: Long?, val medianMs: Long?, val maxMs: Long?) {
    override fun toString(): String = "ok=$ok failed=$failed min=${minMs ?: "-"} median=${medianMs ?: "-"} max=${maxMs ?: "-"}"
}

object Rounds {
    /** Summarises one timing per round; null is a round that failed or timed out. */
    fun summarize(values: List<Long?>): RoundSummary {
        val ok = values.filterNotNull().sorted()
        val median = when {
            ok.isEmpty() -> null
            ok.size % 2 == 1 -> ok[ok.size / 2]
            else -> (ok[ok.size / 2 - 1] + ok[ok.size / 2]) / 2
        }
        return RoundSummary(ok.size, values.size - ok.size, ok.firstOrNull(), median, ok.lastOrNull())
    }
}
