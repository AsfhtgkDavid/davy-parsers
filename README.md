# DAVY Parsers

**DAVY Parsers** is a Kotlin/JVM library for extracting player data from supported iframe sources. It runs lightweight JavaScript extractors inside an embedded **QuickJS** runtime bridged to `OkHttpClient`, returning audio translations, stream URLs, subtitles, skip intervals, and required playback headers.

Built-in extractors currently support **Kodik** and **Alloha**, with remote script hot-reloading so parser updates can be delivered without rebuilding the host application.

## Installation

The project targets **Java 21**.

Add the dependency to your `pom.xml`:

```xml
<dependency>
    <groupId>dev.daika</groupId>
    <artifactId>davy-parsers</artifactId>
    <version>1.5.0</version>
</dependency>

```

Or with Gradle Kotlin DSL:

```kotlin
dependencies {
    implementation("dev.daika:davy-parsers:1.5.0")
}

```

Or with Gradle Groovy DSL:

```groovy
dependencies {
    implementation 'dev.daika:davy-parsers:1.5.0'
}

```

## Usage

### Basic Usage (Bundled Scripts)

By default, `Parser.getAllParsers(client)` uses the fallback extractors bundled inside the JAR resources (`ScriptProvider.BundledOnly`):

```kotlin
import dev.daika.davyparsers.Parser
import dev.daika.davyparsers.ParserEvent
import okhttp3.OkHttpClient

val client = OkHttpClient()
val iframeUrl = "https://example.com/embed"
val referer = "https://example.com"

val parser = Parser.getParserForUrl(iframeUrl, Parser.getAllParsers(client))
    ?: error("Unsupported iframe URL")

val playerData = parser.parse(iframeUrl, referer)

// Forward playback lifecycle events when needed (e.g., WebSocket heartbeats)
parser.sendEvent(ParserEvent.RESUMED(currentTime = 0L))

// Release QuickJS runtime, timers, and active WebSockets when done
parser.closeSession()

```

`parse()` is a suspending function, so call it from a coroutine.

### Attaching Playback Interceptors (`OkHttpClient`)

CDNs often require specific `Referer`, `Origin`, `User-Agent`, or dynamic session headers (including token rotation during playback) when fetching `.m3u8` manifests and `.ts` segments. `PlayerData` exposes `interceptor` and `networkInterceptor` functions that attach and update those headers automatically.

Because both properties match OkHttp's `Interceptor` SAM signature (`(Interceptor.Chain) -> Response`), you can register them directly on a media player `OkHttpClient` (for example, with Media3 / ExoPlayer's `OkHttpDataSource.Factory`):

```kotlin
val playbackClient = client.newBuilder()
    .addInterceptor(playerData.interceptor)
    .addNetworkInterceptor(playerData.networkInterceptor)
    .build()

```

> **Note:** Attach both `interceptor` and `networkInterceptor`—some extractors inject initial request headers at the application layer while rewriting or signing redirect/segment headers at the network layer.

### Remote Script Updates (`ScriptProvider`)

To update extractors dynamically from a remote source without rebuilding the host application, pass a custom `ScriptProvider` implementation. If a parse attempt fails, `JsParser` automatically retries once with `forceRefresh = true`.

Pre-built extractor scripts are available directly via **jsDelivr** (targeting `@main` so CDN caches refresh automatically after updates):

* **Minified sources:** `https://cdn.jsdelivr.net/gh/AsfhtgkDavid/davy-parsers@main/scripts/{parserId}.min.js`
* **Raw sources:** `https://cdn.jsdelivr.net/gh/AsfhtgkDavid/davy-parsers@main/scripts/{parserId}.js`

#### Example: In-Memory Cache with OkHttp

```kotlin
import dev.daika.davyparsers.Parser
import dev.daika.davyparsers.ScriptProvider
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request
import java.util.concurrent.ConcurrentHashMap

class JsDelivrScriptProvider(
    private val client: OkHttpClient,
    private val useMinified: Boolean = true,
) : ScriptProvider {

    private val cache = ConcurrentHashMap<String, String>()

    override suspend fun getScript(parserId: String, forceRefresh: Boolean): String {
        if (!forceRefresh) {
            cache[parserId]?.let { return it }
        }

        val url = if (useMinified) {
            "https://cdn.jsdelivr.net/gh/AsfhtgkDavid/davy-parsers@main/scripts/$parserId.min.js"
        } else {
            "https://cdn.jsdelivr.net/gh/AsfhtgkDavid/davy-parsers@main/scripts/$parserId.js"
        }

        return fetchScript(url)?.also { cache[parserId] = it }
            ?: ScriptProvider.getBundledScript(parserId)
    }

    private suspend fun fetchScript(url: String): String? = withContext(Dispatchers.IO) {
        val request = Request.Builder().url(url).build()
        runCatching {
            client.newCall(request).execute().use { response ->
                if (response.isSuccessful) response.body?.string() else null
            }
        }.getOrNull()
    }
}

val parsers = Parser.getAllParsers(client, JsDelivrScriptProvider(client))

```

#### Example: Persistent Disk Cache (Android / JVM)

For production apps, persist downloaded scripts to disk so cold starts do not block on network requests:

```kotlin
import dev.daika.davyparsers.ScriptProvider
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.File

class DiskCachedScriptProvider(
    private val client: OkHttpClient,
    private val cacheDir: File,
) : ScriptProvider {

    init {
        cacheDir.mkdirs()
    }

    override suspend fun getScript(parserId: String, forceRefresh: Boolean): String {
        val cachedFile = File(cacheDir, "$parserId.min.js")

        if (!forceRefresh && cachedFile.exists()) {
            return cachedFile.readText()
        }

        val url = "https://cdn.jsdelivr.net/gh/AsfhtgkDavid/davy-parsers@main/scripts/$parserId.min.js"
        val downloaded = withContext(Dispatchers.IO) {
            runCatching {
                client.newCall(Request.Builder().url(url).build()).execute().use { response ->
                    if (response.isSuccessful) response.body?.string() else null
                }
            }.getOrNull()
        }

        if (downloaded != null) {
            withContext(Dispatchers.IO) { cachedFile.writeText(downloaded) }
            return downloaded
        }

        // Fall back to stale disk cache or bundled JAR resource
        return if (cachedFile.exists()) {
            cachedFile.readText()
        } else {
            ScriptProvider.getBundledScript(parserId)
        }
    }
}

```

## Extractor Scripts

Extractor scripts live in [`scripts/`](scripts/) (`alloha.js`, `kodik.js`) and are packaged into the library resources at build time. Each script registers `globalThis.parser` (`parse`, `onEvent`, `closeSession`) and communicates with the host via `globalThis.bridge` (`http`, `wsOpen`, emitHeaders`, hashing, and Base64 helpers).

## Contributing

1. Fork the repository and create a feature branch.
2. Add or update extractors in `scripts/` and verify with `./gradlew test`.
3. Open a pull request.

## License

Licensed under the **GNU Affero General Public License v3.0**. See the [LICENSE](LICENSE) file for details.
