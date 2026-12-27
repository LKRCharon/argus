package com.kairong.argus.data

import org.json.JSONObject
import java.util.UUID

/** Exact parity with `agentlink/packages/wire/src/device.ts` & `device-framing.ts`. */
object UnifiedDeviceProtocol {
    const val VERSION = 1
    const val REPLY_LIMIT_BYTES = 8 * 1024 * 1024
    const val MAX_CHUNK_CHARS = 16_000
    const val MAX_CHUNKS = 525
    const val MAX_CONCURRENT_ASSEMBLIES = 8
    const val ASSEMBLY_TTL_MS = 10_000L

    val ALL_CAPABILITIES = setOf(
        "desktop.read",
        "desktop.control",
        "desktop.approve",
        "view.read",
        "view.control",
    )

    fun capabilityFor(operation: String): String = when {
        operation in setOf("desktop.approval", "desktop.alert.action") -> "desktop.approve"
        operation in setOf("desktop.create", "desktop.input", "desktop.interrupt", "desktop.select", "agents.start", "agents.input", "agents.interrupt") -> "desktop.control"
        operation in setOf("view.windows", "view.acquire", "view.input", "view.release") -> "view.control"
        operation.startsWith("view.") -> "view.read"
        else -> "desktop.read"
    }

    fun buildHello(requester: String, target: String, nonce: String = UUID.randomUUID().toString()): Map<String, Any?> = mapOf(
        "kind" to "device-hello",
        "v" to VERSION,
        "nonce" to nonce,
        "requester" to requester,
        "target" to target,
    )

    fun buildRequest(
        requester: String,
        target: String,
        session: String,
        operation: String,
        params: Map<String, Any?>,
        capabilities: Set<String>,
        requestId: String = UUID.randomUUID().toString(),
        deadlineAt: Long = System.currentTimeMillis() + 9_000L,
    ): Map<String, Any?> {
        val capability = if (operation == "device.ping") {
            capabilities.firstOrNull() ?: "desktop.read"
        } else {
            capabilityFor(operation)
        }
        return mapOf(
            "kind" to "device-request",
            "v" to VERSION,
            "requestId" to requestId,
            "requester" to requester,
            "target" to target,
            "session" to session,
            "deadlineAt" to deadlineAt,
            "capability" to capability,
            "operation" to operation,
            "params" to params,
        )
    }
}

data class UnifiedDeviceReady(
    val nonce: String,
    val requester: String,
    val target: String,
    val session: String,
    val capabilities: Set<String>,
)

/** Reassembles bounded `device-chunk` frames for both `device-reply` and `device-event`. */
class DeviceReplyAssembler(private val now: () -> Long = { System.currentTimeMillis() }) {
    private data class Entry(
        val at: Long,
        val parts: Array<String?>,
        var next: Int = 0,
        var bytes: Int = 0,
    )

    private val entries = HashMap<String, Entry>()

    @Synchronized
    fun clear() {
        entries.clear()
    }

    @Synchronized
    fun accept(frame: Map<String, Any?>): Map<String, Any?>? {
        val current = now()
        val iter = entries.entries.iterator()
        while (iter.hasNext()) {
            if (current - iter.next().value.at > UnifiedDeviceProtocol.ASSEMBLY_TTL_MS) iter.remove()
        }
        val requestId = frame["requestId"] as? String ?: throw IllegalArgumentException("Invalid reply chunk")
        val session = frame["session"] as? String ?: throw IllegalArgumentException("Invalid reply chunk")
        val total = (frame["total"] as? Number)?.toInt() ?: throw IllegalArgumentException("Invalid reply chunk")
        val index = (frame["index"] as? Number)?.toInt() ?: throw IllegalArgumentException("Invalid reply chunk")
        val text = frame["text"] as? String ?: throw IllegalArgumentException("Invalid reply chunk")
        if (total < 1 || total > UnifiedDeviceProtocol.MAX_CHUNKS || index < 0 || index >= total || text.length > UnifiedDeviceProtocol.MAX_CHUNK_CHARS) {
            throw IllegalArgumentException("Invalid reply chunk")
        }
        val key = "$session:$requestId"
        if (index == 0) {
            if (entries.size >= UnifiedDeviceProtocol.MAX_CONCURRENT_ASSEMBLIES || entries.containsKey(key)) {
                throw IllegalStateException("Chunk assembly busy")
            }
            entries[key] = Entry(current, arrayOfNulls<String>(total))
        }
        val entry = entries[key]
        if (entry == null || entry.next != index || entry.parts.size != total) {
            entries.remove(key)
            throw IllegalStateException("Reply chunk order mismatch")
        }
        entry.bytes += text.toByteArray(Charsets.UTF_8).size
        if (entry.bytes > UnifiedDeviceProtocol.REPLY_LIMIT_BYTES) {
            entries.remove(key)
            throw IllegalStateException("Reply too large")
        }
        entry.parts[entry.next++] = text
        if (entry.next != total) return null
        entries.remove(key)
        val joined = entry.parts.joinToString(separator = "") { it ?: "" }
        val result = JSONObject(joined).toDeepMap()
        val kind = result["kind"] as? String
        val isReply = kind == "device-reply" && result["requestId"] == requestId
        val isEvent = kind == "device-event" && result["eventId"] == requestId
        if ((!isReply && !isEvent) || result["session"] != session) {
            throw IllegalStateException("Reply binding mismatch")
        }
        return result
    }
}

/** Mutable deep clone & incremental patch application mirroring `web/app.ts`. */
object UnifiedDesktopViewProjection {
    private val FORBIDDEN_KEYS = setOf("__proto__", "prototype", "constructor")

    fun deepMutableCopy(value: Any?): Any? = when (value) {
        is Map<*, *> -> LinkedHashMap<String, Any?>().also { out ->
            for ((k, v) in value) out[k.toString()] = deepMutableCopy(v)
        }
        is List<*> -> ArrayList<Any?>(value.size).also { out ->
            for (item in value) out.add(deepMutableCopy(item))
        }
        else -> value
    }

    @Suppress("UNCHECKED_CAST")
    fun applyPatch(root: Any?, patch: Map<String, Any?>): Any? {
        val path = patch["path"] as? List<*> ?: throw IllegalArgumentException("Invalid view patch")
        if (path.any { it.toString() in FORBIDDEN_KEYS }) throw IllegalArgumentException("Invalid view patch")
        val op = patch["op"] as? String ?: "set"
        val value = deepMutableCopy(patch["value"])
        if (path.isEmpty()) return value
        val mutableRoot = deepMutableCopy(root) ?: throw IllegalStateException("Missing live view")
        var cursor: Any? = mutableRoot
        for (segment in path.dropLast(1)) {
            cursor = when (cursor) {
                is MutableMap<*, *> -> cursor[segment.toString()]
                is MutableList<*> -> {
                    val idx = (segment as? Number)?.toInt() ?: segment.toString().toInt()
                    cursor[idx]
                }
                else -> throw IllegalStateException("Invalid patch target")
            }
        }
        val last = path.last()
        when (cursor) {
            is MutableMap<*, *> -> {
                val map = cursor as MutableMap<String, Any?>
                val key = last.toString()
                when (op) {
                    "append" -> map[key] = (map[key]?.toString() ?: "") + (value?.toString() ?: "")
                    "remove" -> map.remove(key)
                    else -> map[key] = value
                }
            }
            is MutableList<*> -> {
                val list = cursor as MutableList<Any?>
                val idx = (last as? Number)?.toInt() ?: last.toString().toInt()
                when (op) {
                    "append" -> list[idx] = (list[idx]?.toString() ?: "") + (value?.toString() ?: "")
                    "remove" -> list.removeAt(idx)
                    else -> {
                        if (idx == list.size) list.add(value) else list[idx] = value
                    }
                }
            }
            else -> throw IllegalStateException("Invalid patch parent")
        }
        return mutableRoot
    }

    data class ProjectedSession(
        val events: List<Map<String, Any?>>,
        val permissions: List<PermissionReq>,
        val approvalDecisions: Map<String, Triple<String, String, Map<String, Any?>>>,
        val activeTurnId: String?,
        val status: String,
    )

    /** Project a DesktopBridge public view into Android's existing SessionState feed & approval cards. */
    @Suppress("UNCHECKED_CAST")
    fun project(threadId: String, view: Map<String, Any?>): ProjectedSession {
        val turns = view["turns"] as? List<*> ?: emptyList<Any>()
        val events = mutableListOf<Map<String, Any?>>()
        var activeTurnId: String? = null
        var anyFailed = false

        for (rawTurn in turns) {
            val turn = rawTurn as? Map<*, *> ?: continue
            val turnId = turn["id"] as? String
            val turnStatus = turn["status"] as? String
            if (turnStatus == "inProgress" && !turnId.isNullOrBlank()) activeTurnId = turnId
            if (turnStatus == "failed") anyFailed = true
            val messages = turn["messages"] as? List<*> ?: emptyList<Any>()
            for (rawMsg in messages) {
                val msg = rawMsg as? Map<*, *> ?: continue
                val type = msg["type"] as? String ?: continue
                val text = msg["text"] as? String ?: ""
                when (type) {
                    "user" -> events.add(mapOf("type" to "user-text", "text" to text, "ack" to "delivered"))
                    "assistant" -> if (text.isNotEmpty()) events.add(mapOf("type" to "text", "text" to text))
                    "reasoning" -> if (text.isNotEmpty()) events.add(mapOf("type" to "thinking", "text" to text))
                    "activity" -> events.add(
                        mapOf(
                            "type" to "tool-use",
                            "tool" to (msg["title"] as? String ?: "activity"),
                            "summary" to listOfNotNull(text.takeIf { it.isNotBlank() }, (msg["detail"] as? String)?.takeIf { it.isNotBlank() }).joinToString("\n"),
                        )
                    )
                }
            }
            val turnError = turn["error"] as? String
            if (!turnError.isNullOrBlank()) {
                events.add(mapOf("type" to "error", "message" to turnError))
            }
        }

        val rawRequests = view["requests"] as? List<*> ?: emptyList<Any>()
        val permissions = mutableListOf<PermissionReq>()
        val approvalDecisions = mutableMapOf<String, Triple<String, String, Map<String, Any?>>>()
        for (rawReq in rawRequests) {
            val req = rawReq as? Map<*, *> ?: continue
            val reqId = req["id"]?.toString() ?: continue
            val method = req["method"] as? String ?: continue
            val kind = req["kind"] as? String ?: "approval"
            val summaryParts = listOfNotNull(
                (req["reason"] as? String)?.takeIf { it.isNotBlank() },
                req["command"]?.toString()?.takeIf { it.isNotBlank() },
                (req["cwd"] as? String)?.takeIf { it.isNotBlank() }?.let { "cwd: $it" },
            )
            val actions = req["actions"] as? List<*> ?: emptyList<Any>()
            val options = mutableListOf<Map<String, String>>()
            val valueByOptionId = mutableMapOf<String, Any?>()
            actions.forEachIndexed { idx, rawAction ->
                val action = rawAction as? Map<*, *> ?: return@forEachIndexed
                val optId = "opt-$idx"
                val label = action["label"] as? String ?: optId
                options.add(mapOf("id" to optId, "label" to label))
                valueByOptionId[optId] = action["value"]
            }
            permissions.add(
                PermissionReq(
                    sessionId = threadId,
                    agent = "codex",
                    requestId = reqId,
                    toolName = if (kind == "command") "Command" else if (kind == "file") "File" else kind,
                    summary = summaryParts.joinToString("\n").ifBlank { method },
                    options = options,
                )
            )
            approvalDecisions[reqId] = Triple(threadId, method, valueByOptionId)
        }

        val running = view["status"] == "active" || activeTurnId != null
        val status = when {
            permissions.isNotEmpty() -> "waiting_permission"
            running -> "running"
            anyFailed -> "error"
            else -> "done"
        }
        return ProjectedSession(events, permissions, approvalDecisions, activeTurnId, status)
    }
}
