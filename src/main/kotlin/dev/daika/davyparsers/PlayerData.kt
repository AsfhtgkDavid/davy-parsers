package dev.daika.davyparsers

import kotlinx.serialization.Serializable
import okhttp3.Interceptor
import okhttp3.Response

/** Describes one audio translation and its available streams. */
@Serializable
data class Translation(
    val id: String,
    val name: String,
    val streams: List<MediaStream>,
    val isDefault: Boolean = false
)

/** Describes a playable stream variant for a specific quality. */
@Serializable
data class MediaStream(
    val urls: List<String>,
    val quality: String,
)

/** Defines a playback interval that should be skipped automatically. */
@Serializable
data class TimeInterval(
    val start: Long,
    val end: Long
)

/** Describes a subtitle track exposed by the player source. */
@Serializable
data class SubtitleTrack(
    val kind: String,
    val label: String,
    val language: String,
    val src: String,
    val isDefault: Boolean = false
)

/** Aggregates translations, skip intervals, and subtitles for a player. */
@Serializable
data class PlayerData(
    val translations: List<Translation>,
    val skipTimes: List<TimeInterval> = emptyList(),
    val subtitles: List<SubtitleTrack> = emptyList(),
    /** VAR ONLY FOR INTERNAL CHANGING. This is a function that should be used to set needed headers. */
    var interceptor: (Interceptor.Chain) -> Response = { chain -> chain.proceed(chain.request()) },
    /** VAR ONLY FOR INTERNAL CHANGING. This is a function that should be used to set needed headers. */
    var networkInterceptor: (Interceptor.Chain) -> Response = { chain -> chain.proceed(chain.request()) }
)