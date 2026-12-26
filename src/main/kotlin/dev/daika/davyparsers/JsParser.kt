package dev.daika.davyparsers

import com.dokar.quickjs.QuickJs
import com.dokar.quickjs.binding.function
import dev.daika.davyparsers.js.NativeBridge
import kotlinx.coroutines.*
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import okhttp3.Headers
import okhttp3.Interceptor
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import javax.crypto.Cipher
import javax.crypto.spec.IvParameterSpec
import javax.crypto.spec.SecretKeySpec
import kotlin.time.Duration.Companion.seconds

class JsParser(
    private val parserId: String,
    private val urlPredicate: (String) -> Boolean,
    private val client: OkHttpClient,
    private val scriptProvider: ScriptProvider,
    json: Json
) : Parser {

    private val json = Json(from = json) { ignoreUnknownKeys = true }
    private var sessionScope: CoroutineScope? = null
    private var qjs: QuickJs? = null
    private var bridge: NativeBridge? = null

    override fun canParse(iframeUrl: String): Boolean = urlPredicate(iframeUrl)

    override suspend fun parse(
        iframeUrl: String,
        referer: String,
    ): PlayerData {
        val result: PlayerData = try {
            executeParse(iframeUrl, referer, forceRefresh = false)
        } catch (_: Exception) {
            closeSession()
            try {
                executeParse(iframeUrl, referer, forceRefresh = true)
            } catch (retryError: Exception) {
                throw JsParserException(
                    "[$parserId] Parse failed even after script refresh: ${retryError.message}",
                    retryError
                )
            }
        }
        result.interceptor = ::interceptApplication
        result.networkInterceptor = ::interceptNetwork
        return result
    }

    private suspend fun executeParse(
        iframeUrl: String,
        referer: String,
        forceRefresh: Boolean
    ): PlayerData {
        closeSession()

        val scriptCode = scriptProvider.getScript(parserId, forceRefresh)
        val jsDispatcher = Dispatchers.IO.limitedParallelism(1)
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        val runtime = QuickJs.create(jobDispatcher = jsDispatcher)
        val nativeBridge = NativeBridge(
            baseClient = client,
            scope = scope,
            interceptor = ::interceptApplication,
            networkInterceptor = ::interceptNetwork,
            json = json
        )

        sessionScope = scope
        qjs = runtime
        bridge = nativeBridge

        nativeBridge.install(runtime)
        runtime.evaluate<Any?>(BOOTSTRAP_JS)
        runtime.evaluate<Any?>(scriptCode)

        val resultDeferred = CompletableDeferred<String>()

        runtime.function("__nativeResolve") { args ->
            resultDeferred.complete(args[0] as String)
        }
        runtime.function("__nativeReject") { args ->
            resultDeferred.completeExceptionally(
                JsParserException(args.getOrNull(0)?.toString() ?: "Unknown JS error")
            )
        }

        val escapedUrl = json.encodeToString(iframeUrl)
        val escapedRef = json.encodeToString(referer)

        runtime.evaluate<Any?>(
            """
            (async () => {
                try {
                    const data = await globalThis.parser.parse($escapedUrl, $escapedRef);
                    __nativeResolve(JSON.stringify(data));
                } catch (e) {
                    const msg = e && typeof e === "object"
                        ? `${'$'}{e.name || "Error"}: ${'$'}{e.message || ""}\n${'$'}{e.stack || ""}`
                        : String(e);
                    __nativeReject(msg.trim());
                }
            })();
            """.trimIndent()
        )

        val resultJson = resultDeferred.await()
        return json.decodeFromString<PlayerData>(resultJson)
    }

    override fun sendEvent(event: ParserEvent) {
        val runtime = qjs ?: return
        val scope = sessionScope ?: return

        val dto = when (event) {
            is ParserEvent.RESUMED -> JsEventDto("RESUMED", event.currentTime)
            is ParserEvent.PAUSED -> JsEventDto("PAUSED", event.currentTime)
            is ParserEvent.SEEKED -> JsEventDto("SEEKED", event.currentTime)
            is ParserEvent.TRACK_CHANGED -> JsEventDto(
                type = "TRACK_CHANGED",
                currentTime = event.currentTime,
                resolution = event.resolution,
                audioId = event.audioId,
                subtitleId = event.subtitleId
            )

            is ParserEvent.DURATION_UPDATE -> JsEventDto(
                type = "DURATION_UPDATE",
                currentTime = event.currentTime,
                duration = event.duration
            )
        }

        val payload = json.encodeToString(dto)
        scope.launch {
            runCatching {
                runtime.evaluate<Any?>("globalThis.parser?.onEvent?.($payload)")
            }
        }
    }

    override fun closeSession() {
        val scope = sessionScope
        val runtime = qjs
        val nativeBridge = bridge

        sessionScope = null
        qjs = null
        bridge = null

        nativeBridge?.dispose()

        if (scope != null && runtime != null) {
            scope.launch {
                withContext(NonCancellable) {
                    runCatching { runtime.evaluate<Any?>("globalThis.parser?.closeSession?.()") }
                    runCatching { runtime.close() }
                    scope.cancel()
                }
            }
        } else {
            scope?.cancel()
        }
    }

    private fun interceptApplication(chain: Interceptor.Chain): Response =
        runJsInterceptor(chain, jsHookName = "_onRequest", allowPreflight = true)

    private fun interceptNetwork(chain: Interceptor.Chain): Response =
        runJsInterceptor(chain, jsHookName = "_onNetworkRequest", allowPreflight = false)

    private fun runJsInterceptor(
        chain: Interceptor.Chain,
        jsHookName: String,
        allowPreflight: Boolean
    ): Response {
        val originalRequest = chain.request()
        if (sessionScope == null) return chain.proceed(originalRequest)
        val runtime = qjs ?: return chain.proceed(originalRequest)

        val headersList = (0 until originalRequest.headers.size).map { i ->
            listOf(originalRequest.headers.name(i), originalRequest.headers.value(i))
        }

        val payload = json.encodeToString(
            JsNetworkRequest(
                url = originalRequest.url.toString(),
                method = originalRequest.method,
                headers = headersList
            )
        )

        val modifiedJson = runCatching {
            runBlocking {
                withTimeoutOrNull(5.seconds) {
                    runtime.evaluate<String?>("globalThis.bridge?.$jsHookName?.($payload)")
                }
            }
        }.onFailure { e ->
            System.err.println("[$parserId] Interceptor ($jsHookName) JS error: ${e.message}")
        }.getOrNull() ?: return chain.proceed(originalRequest)

        val interceptResult = runCatching {
            json.decodeFromString<JsInterceptResult>(modifiedJson)
        }.onFailure { e ->
            System.err.println("[$parserId] Interceptor ($jsHookName) JSON decode error: ${e.message}\nRaw: $modifiedJson")
        }.getOrNull() ?: return chain.proceed(originalRequest)

        if (allowPreflight) {
            interceptResult.preflight?.let { pre ->
                val preHeaders = Headers.Builder().apply {
                    pre.headers.forEach { pair ->
                        if (pair.size >= 2) addUnsafeNonAscii(pair[0], pair[1])
                    }
                }.build()

                val preRequest = originalRequest.newBuilder()
                    .url(pre.url ?: originalRequest.url.toString())
                    .method(pre.method, null)
                    .headers(preHeaders)
                    .build()

                chain.proceed(preRequest).close()
            }
        } else if (interceptResult.preflight != null) {
            System.err.println("[$parserId] Warning: 'preflight' ignored in networkInterceptor; use setInterceptor() instead.")
        }

        val parsedHeaders = Headers.Builder().apply {
            interceptResult.headers?.forEach { pair ->
                if (pair.size >= 2) addUnsafeNonAscii(pair[0], pair[1])
            }
        }.build()

        if (interceptResult.body != null || interceptResult.status != null) {
            val contentType = parsedHeaders["Content-Type"]?.toMediaTypeOrNull()
                ?: "text/plain; charset=utf-8".toMediaTypeOrNull()
            val code = interceptResult.status ?: 200

            return Response.Builder()
                .request(originalRequest)
                .protocol(Protocol.HTTP_1_1)
                .code(code)
                .message(if (code == 200) "OK" else "Intercepted")
                .headers(parsedHeaders)
                .body((interceptResult.body ?: "").toResponseBody(contentType))
                .build()
        }

        val finalRequest = originalRequest.newBuilder().apply {
            interceptResult.url?.let { url(it) }
            if (interceptResult.headers != null) headers(parsedHeaders)
        }.build()

        val response = chain.proceed(finalRequest)
        val transform = interceptResult.transform ?: return response
        if (!response.isSuccessful) return response

        var bytes = response.body.bytes()
        if (transform.stripBmp && bytes.size > 54 && bytes[0] == 0x42.toByte() && bytes[1] == 0x4D.toByte()) {
            bytes = bytes.copyOfRange(54, bytes.size)
        }
        transform.aesCtrKeyHex?.let { keyHex ->
            if (bytes.size > 16) {
                val keyBytes = ByteArray(keyHex.length / 2) { i ->
                    keyHex.substring(i * 2, i * 2 + 2).toInt(16).toByte()
                }
                val iv = bytes.copyOfRange(0, 16)
                val cipher = Cipher.getInstance("AES/CTR/NoPadding").apply {
                    init(
                        Cipher.DECRYPT_MODE,
                        SecretKeySpec(keyBytes, "AES"),
                        IvParameterSpec(iv)
                    )
                }
                bytes = cipher.doFinal(bytes, 16, bytes.size - 16)
            }
        }

        val mediaType = response.body.contentType()
        return response.newBuilder()
            .removeHeader("Content-Length")
            .body(bytes.toResponseBody(mediaType))
            .build()
    }

    companion object {
        private val BOOTSTRAP_JS = """
            const __timers = new Map();
            let __timerSeq = 1;
            globalThis.__fireTimer = (id) => __timers.get(id)?.();

            globalThis.setInterval = (fn, ms) => {
                const cbId = __timerSeq++;
                __timers.set(cbId, fn);
                const nativeId = __nativeSetInterval(cbId, ms);
                return { cbId, nativeId };
            };
            globalThis.clearInterval = (handle) => {
                if (!handle) return;
                __timers.delete(handle.cbId);
                __nativeClearInterval(handle.nativeId);
            };
            
            const __httpPending = new Map();
            globalThis.__onHttpResolve = (id, raw) => {
                const p = __httpPending.get(id);
                if (p) {
                    __httpPending.delete(id);
                    p.resolve(JSON.parse(raw));
                }
            };
            globalThis.__onHttpReject = (id, msg) => {
                const p = __httpPending.get(id);
                if (p) {
                    __httpPending.delete(id);
                    p.reject(new Error(msg));
                }
            };

            const __wsListeners = new Map();
            globalThis.__onWsOpen = (id) => __wsListeners.get(id)?.onopen?.();
            globalThis.__onWsMessage = (id, data) => __wsListeners.get(id)?.onmessage?.({ data });
            globalThis.__onWsClose = (id, code, reason) => {
                __wsListeners.get(id)?.onclose?.({ code, reason });
                __wsListeners.delete(id);
            };
            globalThis.__onWsError = (id, message) => __wsListeners.get(id)?.onerror?.({ message });

            globalThis.atob = (b64) => __nativeBase64Decode(b64);
            globalThis.btoa = (str) => __nativeBase64Encode(str);
            
            let __appInterceptor = null;
            let __networkInterceptor = null;

            globalThis.bridge = {
                async http(opts) {
                    return new Promise((resolve, reject) => {
                        const id = __nativeHttp(JSON.stringify(opts));
                        __httpPending.set(id, { resolve, reject });
                    });
                },
                wsOpen(url, headers = {}) {
                    const id = __nativeWsOpen(url, JSON.stringify(headers));
                    const socket = {
                        send: (data) => __nativeWsSend(id, typeof data === 'string' ? data : JSON.stringify(data)),
                        close: (code = 1000) => {
                            __wsListeners.delete(id);
                            __nativeWsClose(id, code);
                        },
                        onopen: null,
                        onmessage: null,
                        onclose: null,
                        onerror: null
                    };
                    __wsListeners.set(id, socket);
                    return socket;
                },
                setInterceptor(fn) {
                    __appInterceptor = fn;
                },
                _onRequest(req) {
                    if (!__appInterceptor) return null;
                    try {
                        const result = __appInterceptor(req);
                        return result ? JSON.stringify(result) : null;
                    } catch (e) {
                        return null;
                    }
                },
                setNetworkInterceptor(fn) {
                    __networkInterceptor = fn;
                },
                _onNetworkRequest(req) {
                    if (!__networkInterceptor) return null;
                    try {
                        const result = __networkInterceptor(req);
                        return result ? JSON.stringify(result) : null;
                    } catch (e) {
                        return null;
                    }
                },
                sha256: (s) => __nativeHash("SHA-256", s),
                sha256Hex: (hex) => __nativeHashHex("SHA-256", hex),
                md5: (s) => __nativeHash("MD5", s),
                hmacSha256: (key, data) => __nativeHmacSha256(key, data),
                randomHex: (bytes) => __nativeRandomHex(bytes)
            };
        """.trimIndent()
    }
}

@Serializable
private data class JsEventDto(
    val type: String,
    val currentTime: Long,
    val resolution: String? = null,
    val audioId: String? = null,
    val subtitleId: Int? = null,
    val duration: Long? = null
)

class JsParserException(message: String, cause: Throwable? = null) :
    ParserException(message, cause)

@Serializable
private data class JsNetworkRequest(
    val url: String,
    val method: String,
    val headers: List<List<String>>
)

@Serializable
private data class JsInterceptResult(
    val url: String? = null,
    val headers: List<List<String>>? = null,
    val status: Int? = null,
    val body: String? = null,
    val preflight: JsPreflightRequest? = null,
    val transform: JsResponseTransform? = null
)

@Serializable
private data class JsResponseTransform(
    val stripBmp: Boolean = false,
    val aesCtrKeyHex: String? = null
)

@Serializable
private data class JsPreflightRequest(
    val method: String = "OPTIONS",
    val url: String? = null,
    val headers: List<List<String>> = emptyList()
)