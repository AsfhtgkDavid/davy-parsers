package dev.daika.davyparsers

import okhttp3.OkHttpClient

/** Defines a parser that extracts player data from an iframe URL. */
interface Parser {
    /** Parses the given iframe URL into player data.
     *  @param iframeUrl The URL of the iframe to parse.
     *  @param referer The referer URL to use for the request.
     *  @param onHeadersChanged A callback that is invoked when the headers change during parsing. Sends only the changed headers.
     *  @return The parsed player data.
     *  @throws ParserException If an error occurs while parsing.
     */
    suspend fun parse(iframeUrl: String, referer: String, onHeadersChanged: (Map<String, String>) -> Unit): PlayerData

    /** Determines if this parser can handle the given iframe URL.
     *  @param iframeUrl The URL of the iframe to check.
     *  @return True if this parser can handle the URL, false otherwise.
     */
    fun canParse(iframeUrl: String): Boolean

    /** Closes any resources associated with this parser. */
    fun closeSession() {
        // Default implementation does nothing.
    }

    /** Sends an event to the server.
     *  @param event The event to send.
     */
    fun sendEvent(event: ParserEvent) {
        // Default implementation does nothing.
    }

    companion object {
        /** Returns a list of all available parsers.
         *  @param client The OkHttpClient to use for network requests.
         *  @return A list of all available parsers.
         */
        @Deprecated(
            message = "Use getAllParsers(client, scriptProvider) to support dynamically updated JS extractors.",
            replaceWith = ReplaceWith(
                "Parser.getAllParsers(client, ScriptProvider.BundledOnly)",
                "dev.daika.davyparsers.ScriptProvider"
            )
        )
        fun getAllParsers(client: OkHttpClient): List<Parser> = getAllParsers(client, ScriptProvider.BundledOnly)

        /** Returns a list of all available parsers with a custom script provider.
         *  @param client The OkHttpClient to use for network requests.
         *  @param scriptProvider The ScriptProvider to use for fetching parser scripts.
         *  @return A list of all available parsers.
         */
        fun getAllParsers(client: OkHttpClient, scriptProvider: ScriptProvider): List<Parser> = listOf(
            JsParser("kodik", { url -> url.contains("kodik") }, client, scriptProvider),
            JsParser("alloha", { url -> url.contains("alloha") }, client, scriptProvider),
        )

        /** Returns the first parser that can handle the given iframe URL.
         *  @param iframeUrl The URL of the iframe to parse.
         *  @param parsers The list of parsers to check.
         *  @return The first parser that can handle the URL, or null if none can.
         */
        fun getParserForUrl(iframeUrl: String, parsers: List<Parser>): Parser? {
            return parsers.firstOrNull { it.canParse(iframeUrl) }
        }
    }
}

/** Represents an exception that occurs during parsing. */
sealed class ParserException(message: String, cause: Throwable? = null) : RuntimeException(message, cause)

/** Represents an event that parser should send to the server. */
sealed interface ParserEvent {
    data class RESUMED(val currentTime: Long) : ParserEvent
    data class PAUSED(val currentTime: Long) : ParserEvent
    data class SEEKED(val currentTime: Long) : ParserEvent
    data class TRACK_CHANGED(
        val currentTime: Long,
        val resolution: String,
        val audioId: String,
        val subtitleId: Int
    ) : ParserEvent

    data class DURATION_UPDATE(val currentTime: Long, val duration: Long) : ParserEvent
}