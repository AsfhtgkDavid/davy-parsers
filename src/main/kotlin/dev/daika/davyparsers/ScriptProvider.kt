package dev.daika.davyparsers

/** Provides a script provider for the parser. Implementations of this interface should supply the necessary scripts for parsing player data. */
fun interface ScriptProvider {
    /** Returns the script content as a string.
     * @param parserId The identifier of the parser for which the script is requested.
     * @param forceRefresh If true, forces a refresh of the script content, bypassing any cached versions.
     *  @return The script content.
     */
    suspend fun getScript(parserId: String, forceRefresh: Boolean): String

    companion object {
        fun getBundledScript(parserId: String): String {
            val stream = ScriptProvider::class.java.classLoader?.getResourceAsStream("$parserId.js")
                ?: throw IllegalArgumentException("No bundled script found for parser ID: $parserId")
            return stream.bufferedReader().use { it.readText() }
        }

        val BundledOnly = ScriptProvider { parserId, _ -> getBundledScript(parserId) }
    }
}