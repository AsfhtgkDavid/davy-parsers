package dev.daika.davyparsers.js

import com.dokar.quickjs.QuickJs
import com.dokar.quickjs.binding.function
import dev.daika.davyparsers.InMemoryCookieJar
import dev.daika.davyparsers.await
import kotlinx.coroutines.*
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import okhttp3.*
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.RequestBody.Companion.toRequestBody
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.concurrent.ConcurrentHashMap
import java.util.zip.GZIPInputStream
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec
import kotlin.io.encoding.Base64

internal class NativeBridge(
    baseClient: OkHttpClient,
    private val scope: CoroutineScope,
    interceptor: (Interceptor.Chain) -> Response,
    networkInterceptor: (Interceptor.Chain) -> Response,
    json: Json
) {
    private val json = Json(from = json) { ignoreUnknownKeys = true }
    private val httpClient = baseClient.newBuilder()
        .cookieJar(InMemoryCookieJar())
        .addInterceptor(interceptor)
        .addNetworkInterceptor(networkInterceptor)
        .build()

    private val wsClient = httpClient.newBuilder()
        .build()

    private val base64 = Base64.withPadding(Base64.PaddingOption.ABSENT_OPTIONAL)
    private val sockets = ConcurrentHashMap<Int, WebSocket>()
    private val timers = ConcurrentHashMap<Int, Job>()
    private var nextId = 1

    fun install(qjs: QuickJs) {
        qjs.function("__nativeHttp") { args ->
            val reqId = nextId++
            val reqJson = args[0] as String

            scope.launch(Dispatchers.IO) {
                runCatching {
                    val reqDto = json.decodeFromString<JsHttpRequest>(reqJson)
                    val builder = Request.Builder().url(reqDto.url)
                    reqDto.headers.forEach { (k, v) -> builder.header(k, v) }

                    val method = reqDto.method.uppercase()
                    val body = when {
                        method == "GET" || method == "HEAD" -> null
                        reqDto.form != null -> {
                            val encoded = reqDto.form.entries.joinToString("&") { (k, v) ->
                                "${java.net.URLEncoder.encode(k, "UTF-8")}=${java.net.URLEncoder.encode(v, "UTF-8")}"
                            }
                            encoded.toRequestBody("application/x-www-form-urlencoded; charset=UTF-8".toMediaType())
                        }

                        reqDto.body != null -> {
                            val contentType = reqDto.headers["Content-Type"] ?: "text/plain; charset=utf-8"
                            reqDto.body.toRequestBody(contentType.toMediaType())
                        }

                        else -> ByteArray(0).toRequestBody(null)
                    }

                    builder.method(method, body)

                    httpClient.newCall(builder.build()).await().use { response ->
                        val respHeaders = response.headers.toMultimap()
                            .mapValues { (_, values) -> values.joinToString(", ") }
                        val respBody = if (respHeaders.keys.any { it.equals("content-encoding", true) }) {
                            val encoding = respHeaders.entries
                                .firstOrNull { it.key.equals("content-encoding", true) }?.value ?: ""
                            if (encoding.equals("gzip", true)) {
                                GZIPInputStream(response.body.byteStream())
                                    .bufferedReader(Charsets.UTF_8)
                                    .use { it.readText() }
                            } else {
                                response.body.string()
                            }
                        } else {
                            response.body.string()
                        }

                        json.encodeToString(
                            JsHttpResponse(
                                status = response.code,
                                url = response.request.url.toString(),
                                headers = respHeaders,
                                body = respBody
                            )
                        )
                    }
                }.onSuccess { resultJson ->
                    val escaped = json.encodeToString(resultJson)
                    dispatchToJs(qjs, "globalThis.__onHttpResolve?.($reqId, $escaped)")
                }.onFailure { err ->
                    val escaped = json.encodeToString(err.message ?: "HTTP error")
                    dispatchToJs(qjs, "globalThis.__onHttpReject?.($reqId, $escaped)")
                }
            }

            reqId
        }

        qjs.function("__nativeWsOpen") { args ->
            val url = args[0] as String
            val headersMap = json.decodeFromString<Map<String, String>>(args[1] as String)
            val wsId = nextId++

            val reqBuilder = Request.Builder().url(url)
            headersMap.forEach { (k, v) -> reqBuilder.header(k, v) }

            val ws = wsClient.newWebSocket(reqBuilder.build(), object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    dispatchToJs(qjs, "globalThis.__onWsOpen?.($wsId)")
                }

                override fun onMessage(webSocket: WebSocket, text: String) {
                    val escaped = json.encodeToString(text)
                    dispatchToJs(qjs, "globalThis.__onWsMessage?.($wsId, $escaped)")
                }

                override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                    sockets.remove(wsId)
                    val escaped = json.encodeToString(reason)
                    dispatchToJs(qjs, "globalThis.__onWsClose?.($wsId, $code, $escaped)")
                }

                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                    sockets.remove(wsId)
                    val escaped = json.encodeToString(t.message ?: "WebSocket failure")
                    dispatchToJs(qjs, "globalThis.__onWsError?.($wsId, $escaped)")
                }
            })

            sockets[wsId] = ws
            wsId
        }

        qjs.function("__nativeWsSend") { args ->
            val wsId = (args[0] as Number).toInt()
            val payload = args[1] as String
            sockets[wsId]?.send(payload) ?: false
        }

        qjs.function("__nativeWsClose") { args ->
            val wsId = (args[0] as Number).toInt()
            val code = (args.getOrNull(1) as? Number)?.toInt() ?: 1000
            sockets.remove(wsId)?.close(code, null)
        }

        qjs.function("__nativeSetInterval") { args ->
            val callbackId = (args[0] as Number).toInt()
            val delayMs = (args[1] as Number).toLong().coerceAtLeast(50L)
            val timerId = nextId++
            timers[timerId] = scope.launch {
                while (isActive) {
                    delay(delayMs)
                    qjs.evaluate<Any?>("globalThis.__fireTimer?.($callbackId)")
                }
            }
            timerId
        }

        qjs.function("__nativeClearInterval") { args ->
            val timerId = (args[0] as Number).toInt()
            timers.remove(timerId)?.cancel()
        }

        qjs.function("__nativeBase64Encode") { args ->
            base64.encode((args[0] as String).toByteArray(Charsets.UTF_8))
        }

        qjs.function("__nativeBase64Decode") { args ->
            String(base64.decode(args[0] as String), Charsets.UTF_8)
        }

        qjs.function("__nativeHash") { args ->
            val algo = args[0] as String // "SHA-256", "MD5", "SHA-1"
            val input = args[1] as String
            MessageDigest.getInstance(algo)
                .digest(input.toByteArray(Charsets.UTF_8))
                .joinToString("") { "%02x".format(it) }
        }

        qjs.function("__nativeHashHex") { args ->
            val algo = args[0] as String
            val hex = args[1] as String
            val bytes = ByteArray(hex.length / 2) { i ->
                hex.substring(i * 2, i * 2 + 2).toInt(16).toByte()
            }
            MessageDigest.getInstance(algo)
                .digest(bytes)
                .joinToString("") { "%02x".format(it) }
        }

        qjs.function("__nativeHmacSha256") { args ->
            val key = (args[0] as String).toByteArray(Charsets.UTF_8)
            val data = (args[1] as String).toByteArray(Charsets.UTF_8)
            val mac = Mac.getInstance("HmacSHA256").apply {
                init(SecretKeySpec(key, "HmacSHA256"))
            }
            mac.doFinal(data).joinToString("") { "%02x".format(it) }
        }

        qjs.function("__nativeRandomHex") { args ->
            val bytesCount = (args[0] as Number).toInt()
            val bytes = ByteArray(bytesCount)
            SecureRandom().nextBytes(bytes)
            bytes.joinToString("") { "%02x".format(it) }
        }
    }

    private fun dispatchToJs(qjs: QuickJs, code: String) {
        scope.launch {
            runCatching { qjs.evaluate<Any?>(code) }
        }
    }

    fun dispose() {
        timers.values.forEach { it.cancel() }
        timers.clear()
        sockets.values.forEach { it.close(1000, null) }
        sockets.clear()
    }
}

@Serializable
private data class JsHttpRequest(
    val url: String,
    val method: String = "GET",
    val headers: Map<String, String> = emptyMap(),
    val form: Map<String, String>? = null,
    val body: String? = null
)

@Serializable
private data class JsHttpResponse(
    val status: Int,
    val url: String,
    val headers: Map<String, String>,
    val body: String
)