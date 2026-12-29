package com.usemue.phone.walk.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class LinksTest {
    private val id = "th_01jq7zk3v9w2x4y6b8c0d1e2f3"
    private val servers = listOf("pa_a" to "https://mue.example.com", "pa_b" to "https://Other.example:8443/", "pa_c" to "https://host.example/mue")

    @Test fun `a thread ID is th_ and a lower-case ULID`() {
        assertTrue(isThreadId(id))
        assertFalse(isThreadId(id.dropLast(1)))
        assertFalse(isThreadId(id + "a"))
        assertFalse(isThreadId(id.uppercase()))
        assertFalse(isThreadId("ms_01jq7zk3v9w2x4y6b8c0d1e2f3"))
    }

    @Test fun `a thread page on a paired server is that server's thread`() {
        assertEquals(ThreadRef("pa_a", id), threadAt("https://mue.example.com/t/$id", servers))
        assertEquals(ThreadRef("pa_a", id), threadAt("https://MUE.example.com/t/$id/", servers))
        assertEquals(ThreadRef("pa_a", id), threadAt("https://mue.example.com:443/t/$id?x=1#ms_1", servers))
        assertEquals(ThreadRef("pa_b", id), threadAt("https://other.example:8443/t/$id", servers))
        assertEquals(ThreadRef("pa_c", id), threadAt("https://host.example/mue/t/$id", servers))
        // The first pairing at that address wins.
        assertEquals(ThreadRef("pa_a", id), threadAt("https://mue.example.com/t/$id", servers + ("pa_d" to "https://mue.example.com")))
    }

    @Test fun `anything else is not an in-app thread`() {
        assertNull(threadAt("http://mue.example.com/t/$id", servers)) // cleartext
        assertNull(threadAt("https://evil.example/t/$id", servers)) // not paired
        assertNull(threadAt("https://mue.example.com.evil.example/t/$id", servers))
        assertNull(threadAt("https://other.example/t/$id", servers)) // the wrong port
        assertNull(threadAt("https://host.example/t/$id", servers)) // outside the server's path
        assertNull(threadAt("https://mue.example.com/c/$id", servers))
        assertNull(threadAt("https://mue.example.com/t/$id/more", servers))
        assertNull(threadAt("https://mue.example.com/t/${id.dropLast(1)}", servers))
        assertNull(threadAt("https://mue.example.com/x/t/$id", servers))
        assertNull(threadAt("not a url at all %%", servers))
        assertNull(threadAt("https://mue.example.com/t/$id", emptyList()))
    }
}
