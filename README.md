# DAVY Parsers

**DAVY Parsers** is a Kotlin/JVM library for extracting player data from supported iframe sources. It runs lightweight
JavaScript extractors inside an embedded **QuickJS** runtime bridged to `OkHttpClient`, returning audio translations,
stream URLs, subtitles, skip intervals, and required playback headers.

Built-in extractors currently support **Kodik** and **Alloha**, with remote script hot-reloading so parser updates can
be delivered without rebuilding the host application.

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

By default, `Parser.getAllParsers(client)` uses the fallback extractors bundled inside the JAR resources
(`ScriptProvider.BundledOnly`):

```kotlin
import dev.daika.davyparsers.Parser
import dev.daika.davyparsers.ParserEvent
import okhttp3.OkHttpClient

val client = OkHttpClient()
val iframeUrl = "[https://example.com/embed](https://example.com/embed)"
val referer = "[https://example.com](https://example.com)"

val parser = Parser.getParserForUrl(iframeUrl, Parser.getAllParsers(client))
    ?: error("Unsupported iframe URL")

val playerData = parser.parse(iframeUrl, referer) { updatedHeaders ->
    // Apply dynamic header updates (e.g., rotating tokens during playback)
}

// Forward playback lifecycle events when needed (e.g., WebSocket heartbeats)
parser.sendEvent(ParserEvent.RESUMED(currentTime = 0L))

// Release QuickJS runtime, timers, and active WebSockets when done
parser.closeSession()

```

`parse()` is a suspending function, so call it from a coroutine.

### Remote Script Updates (`ScriptProvider`)

To update extractors dynamically from a remote source (such as GitHub) and manage caching on the host side, pass a
custom `ScriptProvider` implementation. If a parse attempt fails, `JsParser` automatically retries once with
`forceRefresh = true`:

```kotlin
import dev.daika.davyparsers.Parser
import dev.daika.davyparsers.ScriptProvider

val scriptProvider = ScriptProvider { parserId, forceRefresh ->
    // Fetch from remote cache/network or fall back to bundled script:
    ScriptProvider.getBundledScript(parserId)
}

val parsers = Parser.getAllParsers(client, scriptProvider)

```

## Extractor Scripts

Extractor scripts live in [`scripts/`](scripts/) (`alloha.js`, `kodik.js`) and are packaged into the library resources
at build time. Each script registers `globalThis.parser` (`parse`, `onEvent`,
`closeSession`) and communicates with the host via `globalThis.bridge` (`http`, `wsOpen`, `emitHeaders`, hashing, and
Base64 helpers).

## Contributing

1. Fork the repository and create a feature branch.
2. Add or update extractors in `scripts/` and verify with `./gradlew test`.
3. Open a pull request.

## License

Licensed under the **GNU Affero General Public License v3.0**. See the [LICENSE](LICENSE) file for details.
