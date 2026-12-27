package com.kairong.argus.crypto

/** v1 B-side handshake shared by Android transport and the JVM interop harness.
 * No storage is touched until a confirmed result exists. Failures are terminal. */
class PairingResponder(private val secret: String, private val identity: KeyPair, device: Pair<String, String>) {
    data class Result(val peerPublicKey: ByteArray, val peerDevice: Map<String, Any?>)
    data class Step(val replies: List<Map<String, Any?>>, val result: Result? = null)
    private val eph = generateKeyPair()
    private val deviceInfo = mapOf("name" to device.first, "platform" to device.second)
    private val hello = mapOf("v" to 1, "kind" to "hello", "role" to "B", "ephPub" to b64Encode(eph.publicKey), "device" to deviceInfo)
    private var channel: SecureChannel? = null
    private var confirmKey: ByteArray? = null
    private var transcript: ByteArray? = null
    private var confirmed = false
    private var failed = false
    private var finished = false
    private var peer: Result? = null

    @Synchronized fun handle(message: Map<String, Any?>): Step {
        check(!failed && !finished) { "pairing session terminated" }
        try {
            require((message["v"] as? Number)?.toInt() == 1) { "protocol version" }
            val replies = when (message["kind"]) {
                "hello" -> {
                    require(channel == null && message["role"] == "A") { "protocol order" }
                    val publicKey = b64Decode(message["ephPub"] as String)
                    require(publicKey.size == 32) { "invalid ephemeral key" }
                    val shared = dh(eph.secretKey, publicKey)
                    // TS hashes already-stringified hellos; retain double serialization.
                    transcript = transcriptHash(stableStringify(message), stableStringify(hello))
                    confirmKey = deriveConfirmKey(shared, pepperFromSecret(secret))
                    channel = SecureChannel(deriveChannelKey(shared))
                    listOf(hello, mapOf("v" to 1, "kind" to "confirm", "tag" to b64Encode(confirmTag(confirmKey!!, "B2A", transcript!!))))
                }
                "confirm" -> {
                    require(channel != null && !confirmed) { "protocol order" }
                    require(constantTimeEquals(confirmTag(confirmKey!!, "A2B", transcript!!), b64Decode(message["tag"] as String))) { "key confirmation failed" }
                    confirmed = true
                    listOf(mapOf("v" to 1, "kind" to "identity", "blob" to channel!!.seal(mapOf("v" to 1, "kind" to "identity", "identityPub" to b64Encode(identity.publicKey), "device" to deviceInfo))))
                }
                "identity" -> {
                    require(channel != null && peer == null) { "protocol order" }
                    val payload = channel!!.open(message["blob"] as String)
                    require(payload["kind"] == "identity" && (payload["v"] as? Number)?.toInt() == 1) { "identity format" }
                    val publicKey = b64Decode(payload["identityPub"] as String)
                    require(publicKey.size == 32) { "invalid identity key" }
                    @Suppress("UNCHECKED_CAST")
                    val peerDevice = payload["device"] as Map<String, Any?>
                    require(peerDevice["name"] is String && peerDevice["platform"] is String) { "invalid device" }
                    peer = Result(publicKey, peerDevice)
                    emptyList()
                }
                else -> error("unknown or aborted pairing message")
            }
            val result = if (confirmed) peer else null
            if (result != null) finished = true
            return Step(replies, result)
        } catch (error: Exception) { failed = true; throw error }
    }
}
