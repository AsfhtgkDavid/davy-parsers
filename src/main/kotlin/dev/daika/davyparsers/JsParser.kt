package dev.daika.davyparsers

import com.dokar.quickjs.QuickJs
import com.dokar.quickjs.binding.function
import dev.daika.davyparsers.js.NativeBridge
import kotlinx.coroutines.*
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import okhttp3.OkHttpClient

class JsParser(
    private val parserId: String,
    private val urlPredicate: (String) -> Boolean,
    private val client: OkHttpClient,
    private val scriptProvider: ScriptProvider
) : Parser {

    private val json = Json { ignoreUnknownKeys = true }
    private var sessionScope: CoroutineScope? = null
    private var qjs: QuickJs? = null
    private var bridge: NativeBridge? = null

    override fun canParse(iframeUrl: String): Boolean = urlPredicate(iframeUrl)

    override suspend fun parse(
        iframeUrl: String,
        referer: String,
        onHeadersChanged: (Map<String, String>) -> Unit
    ): PlayerData {
        return try {
            executeParse(iframeUrl, referer, onHeadersChanged, forceRefresh = false)
        } catch (_: Exception) {
            closeSession()
            try {
                executeParse(iframeUrl, referer, onHeadersChanged, forceRefresh = true)
            } catch (retryError: Exception) {
                throw JsParserException(
                    "[$parserId] Parse failed even after script refresh: ${retryError.message}",
                    retryError
                )
            }
        }
    }

    private suspend fun executeParse(
        iframeUrl: String,
        referer: String,
        onHeadersChanged: (Map<String, String>) -> Unit,
        forceRefresh: Boolean
    ): PlayerData {
        closeSession()

        val scriptCode = scriptProvider.getScript(parserId, forceRefresh)
        val jsDispatcher = Dispatchers.IO.limitedParallelism(1)
        val scope = CoroutineScope(SupervisorJob() + jsDispatcher)
        val runtime = QuickJs.create(jobDispatcher = jsDispatcher)
        val nativeBridge = NativeBridge(client, scope, onHeadersChanged)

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

            globalThis.bridge = {
                async http(opts) {
                    const raw = await __nativeHttp(JSON.stringify(opts));
                    return JSON.parse(raw);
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
                emitHeaders(headers) {
                    __nativeEmitHeaders(JSON.stringify(headers));
                },
                sha256: (s) => __nativeHash("SHA-256", s),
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