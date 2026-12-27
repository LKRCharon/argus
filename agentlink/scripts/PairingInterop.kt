import com.kairong.argus.crypto.*
import org.json.JSONObject

fun main(args: Array<String>) {
    val identity = generateKeyPair()
    val responder = PairingResponder(args.firstOrNull() ?: "AAAAAA", identity, "Kotlin fixture" to "android")
    generateSequence(::readLine).forEach { line ->
        try {
            @Suppress("UNCHECKED_CAST")
            val step = responder.handle(JSONObject(line).toMap() as Map<String, Any?>)
            val result = step.result
            println(JSONObject(mapOf("replies" to step.replies, "identityPub" to b64Encode(identity.publicKey), "result" to result?.let { mapOf("peerIdentityPub" to b64Encode(it.peerPublicKey), "longTermKey" to b64Encode(deriveLongTermKey(dh(identity.secretKey, it.peerPublicKey)))) })).toString())
        } catch (error: Exception) { println(JSONObject(mapOf("error" to (error.message ?: "pairing error"))).toString()) }
    }
}
