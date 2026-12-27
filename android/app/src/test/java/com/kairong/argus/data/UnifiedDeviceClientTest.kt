package com.kairong.argus.data

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.UUID

class UnifiedDeviceClientTest {
    @Test
    fun capabilityForMatchesTypeScriptWireContract() {
        assertEquals("desktop.read", UnifiedDeviceProtocol.capabilityFor("desktop.status"))
        assertEquals("desktop.read", UnifiedDeviceProtocol.capabilityFor("desktop.subscribe"))
        assertEquals("desktop.read", UnifiedDeviceProtocol.capabilityFor("desktop.unsubscribe"))
        assertEquals("desktop.control", UnifiedDeviceProtocol.capabilityFor("desktop.input"))
        assertEquals("desktop.control", UnifiedDeviceProtocol.capabilityFor("desktop.interrupt"))
        assertEquals("desktop.approve", UnifiedDeviceProtocol.capabilityFor("desktop.approval"))
        assertEquals("view.read", UnifiedDeviceProtocol.capabilityFor("view.observe"))
        assertEquals("view.control", UnifiedDeviceProtocol.capabilityFor("view.acquire"))
        assertEquals("view.control", UnifiedDeviceProtocol.capabilityFor("view.input"))
    }

    @Test
    fun assemblerReconstructsChunkedRepliesAndEventsAndRejectsTampering() {
        val assembler = DeviceReplyAssembler()
        val session = UUID.randomUUID().toString()
        val requestId = UUID.randomUUID().toString()
        val reply = JSONObject(mapOf(
            "kind" to "device-reply",
            "requestId" to requestId,
            "session" to session,
            "result" to mapOf("text" to "中文".repeat(12_000)),
        )).toString()
        val chunks = reply.chunked(UnifiedDeviceProtocol.MAX_CHUNK_CHARS)
        assertTrue(chunks.size > 1)
        var out: Map<String, Any?>? = null
        chunks.forEachIndexed { idx, part ->
            val res = assembler.accept(mapOf(
                "kind" to "device-chunk",
                "requestId" to requestId,
                "session" to session,
                "index" to idx,
                "total" to chunks.size,
                "text" to part,
            ))
            if (idx < chunks.lastIndex) assertNull(res) else out = res
        }
        assertEquals("device-reply", out?.get("kind"))
        assertEquals(requestId, out?.get("requestId"))

        // Also accepts chunked device-event frames bound by eventId
        val eventId = UUID.randomUUID().toString()
        val eventJson = JSONObject(mapOf(
            "kind" to "device-event",
            "eventId" to eventId,
            "session" to session,
            "event" to mapOf("type" to "patches", "payload" to "x".repeat(20_000)),
        )).toString()
        val eventChunks = eventJson.chunked(UnifiedDeviceProtocol.MAX_CHUNK_CHARS)
        var eventOut: Map<String, Any?>? = null
        eventChunks.forEachIndexed { idx, part ->
            eventOut = assembler.accept(mapOf(
                "kind" to "device-chunk",
                "requestId" to eventId,
                "session" to session,
                "index" to idx,
                "total" to eventChunks.size,
                "text" to part,
            )) ?: eventOut
        }
        assertEquals("device-event", eventOut?.get("kind"))
        assertEquals(eventId, eventOut?.get("eventId"))

        // Rejects out-of-order chunks
        assertThrows(IllegalStateException::class.java) {
            assembler.accept(mapOf(
                "kind" to "device-chunk",
                "requestId" to UUID.randomUUID().toString(),
                "session" to session,
                "index" to 1,
                "total" to 2,
                "text" to "bad",
            ))
        }
    }

    @Test
    fun applyPatchAndProjectProducesTurnsAndNativeApprovalCards() {
        val threadId = UUID.randomUUID().toString()
        val initialView = mapOf(
            "status" to "active",
            "turns" to listOf(
                mapOf(
                    "id" to "turn-1",
                    "status" to "inProgress",
                    "messages" to listOf(
                        mapOf("type" to "user", "text" to "Run tests"),
                        mapOf("type" to "assistant", "text" to "Running"),
                    ),
                )
            ),
            "requests" to listOf(
                mapOf(
                    "id" to "req-42",
                    "method" to "execCommandApproval",
                    "kind" to "command",
                    "reason" to "Needs shell",
                    "command" to "bun test",
                    "cwd" to "/repo",
                    "actions" to listOf(
                        mapOf("label" to "Allow", "value" to "approved"),
                        mapOf("label" to "Deny", "value" to "denied"),
                    ),
                )
            ),
        )

        @Suppress("UNCHECKED_CAST")
        val patched = UnifiedDesktopViewProjection.applyPatch(
            initialView,
            mapOf("op" to "append", "path" to listOf("turns", 0, "messages", 1, "text"), "value" to " now..."),
        ) as Map<String, Any?>

        val projected = UnifiedDesktopViewProjection.project(threadId, patched)
        assertEquals("waiting_permission", projected.status)
        assertEquals("turn-1", projected.activeTurnId)
        assertEquals(2, projected.events.size)
        assertEquals("Running now...", projected.events[1]["text"])
        assertEquals(1, projected.permissions.size)
        assertEquals("req-42", projected.permissions[0].requestId)
        assertEquals("approved", projected.approvalDecisions["req-42"]?.third?.get("opt-0"))
    }
}
