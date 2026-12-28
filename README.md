<div align="center">

# DAVY Parsers

**Lightweight Kotlin/JVM library for extracting video streams, subtitles, and skip intervals from iframe sources.**

[![Maven Central](https://img.shields.io/maven-central/v/dev.daika/davy-parsers?color=blue&label=Maven%20Central)](https://mvnrepository.com/artifact/dev.daika/davy-parsers)
[![Java](https://img.shields.io/badge/Java-21+-ED8B00?logo=openjdk&logoColor=white)](https://openjdk.org/)
[![Kotlin](https://img.shields.io/badge/Kotlin-JVM-7F52FF?logo=kotlin&logoColor=white)](https://kotlinlang.org/)
[![License: AGPL v3](https://img.shields.io/badge/License-AGPL_v3-blue.svg)](LICENSE)

</div>

---

**DAVY Parsers** executes lightweight JavaScript extractors inside an embedded **QuickJS** runtime bridged to
`OkHttpClient`. It returns structured `PlayerData` containing audio translations, stream URLs, subtitles, skip
intervals, and dynamic playback headers — with built-in support for remote script hot-reloading so extractor fixes can
be shipped without rebuilding your app.

## Features

- **Embedded QuickJS Runtime** — isolated, low-overhead JavaScript execution on the JVM.
- **OkHttp Integration** — seamless HTTP/WebSocket bridging and automatic header/token injection for CDN playback.
- **Hot-Reloadable Scripts** — fetch updated extractors dynamically (e.g., via jsDelivr) with automatic fallback to
  bundled resources.
- **Zero-Rebuild Fixes** — `JsParser` automatically retries with `forceRefresh = true` when a parse attempt fails.

## Supported Extractors

| Source     | Script                                   |   Status    |
|:-----------|:-----------------------------------------|:-----------:|
| **Kodik**  | [`scripts/kodik.js`](scripts/kodik.js)   | ✅ Built-in |
| **Alloha** | [`scripts/alloha.js`](scripts/alloha.js) | ✅ Built-in |
| **Aksor**  | [`scripts/aksor.js`](scripts/aksor.js)   | ✅ Built-in |
| **Yummy**  | [`scripts/yummy.js`](scripts/yummy.js)   | ✅ Built-in |

## Installation

> [!NOTE]
> This library targets **Java 21**.

**Gradle (Kotlin DSL):**

```kotlin
dependencies {
    implementation("dev.daika:davy-parsers:1.7.0")
}

```

**Gradle (Groovy DSL):**

```groovy
dependencies {
    implementation 'dev.daika:davy-parsers:1.7.0'
}

```

**Maven:**

```xml

<dependency>
    <groupId>dev.daika</groupId>
    <artifactId>davy-parsers</artifactId>
    <version>1.7.0</version>
</dependency>

```

## Usage

### Basic Usage (Bundled Scripts)

By default, `Parser.getAllParsers(client)` loads fallback extractors bundled inside the JAR
(`ScriptProvider.BundledOnly`). Since `parse()` is a `suspend` function, call it from a coroutine:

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

### Attaching Playback Interceptors (`OkHttpClient`)

CDNs often require specific `Referer`, `Origin`, `User-Agent`, or rotating session headers when fetching `.m3u8`
manifests and `.ts` segments. `PlayerData` exposes `interceptor` and `networkInterceptor` lambdas matching OkHttp's
`Interceptor` SAM signature (`(Interceptor.Chain) -> Response`), ready to plug into Media3 / ExoPlayer
(`OkHttpDataSource.Factory`):

```kotlin
val playbackClient = client.newBuilder()
    .addInterceptor(playerData.interceptor)
    .addNetworkInterceptor(playerData.networkInterceptor)
    .build()

```

> [!IMPORTANT]
> Attach **both** `interceptor` and `networkInterceptor` — some extractors inject initial request headers at the
application layer while rewriting or signing redirect/segment headers at the network layer.

### Remote Script Updates (`ScriptProvider`)

To update extractors dynamically from a remote source without rebuilding the host application, pass a custom
`ScriptProvider` implementation. If a parse attempt fails, `JsParser` automatically retries once with
`forceRefresh = true`.

Pre-built extractor scripts are available directly via **jsDelivr** (targeting `@main` so CDN caches refresh
automatically after updates):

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

Extractor scripts live in [`scripts/`](scripts/) and are packaged into the library resources at build time. Each script
registers `globalThis.parser` (`parse`, `onEvent`, `closeSession`) and communicates with the host via
`globalThis.bridge` (`http`, `wsOpen`, `emitHeaders`, hashing, and Base64 helpers).

## Contributing

1. Fork the repository and create a feature branch.
2. Add or update extractors in `scripts/` and verify with `./gradlew test`.
3. Open a pull request.

## License

Licensed under the **GNU Affero General Public License v3.0**. See the [LICENSE](LICENSE) file for details.
