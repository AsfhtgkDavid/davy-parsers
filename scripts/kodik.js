const USER_AGENT =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
let iframeUrl = "";

bridge.setInterceptor((req) => {
    if (!req.url.includes("kodikplayer.com")) {
        return {headers: {"User-Agent": USER_AGENT, "Origin": iframeUrl}};
    }
});

globalThis.parser = {
    async parse(iframeUrl, referer) {
        globalThis.iframeUrl = iframeUrl;
        const iframeRes = await bridge.http({
            url: iframeUrl,
            method: "GET",
            headers: {
                "User-Agent": USER_AGENT,
                "Referer": referer
            }
        });

        if (iframeRes.status < 200 || iframeRes.status >= 300) {
            throw new Error(`Failed to fetch iframe content: HTTP ${iframeRes.status}`);
        }

        const html = iframeRes.body;
        const urlParams = parseUrlParams(html);
        const hashContainer = parseHashContainer(html);
        const skipTimes = parseSkipSegments(html);
        const translations = parseTranslationsList(html);

        const populatedTranslations = [];
        let allSubtitles = [];

        for (const transInfo of translations) {
            const mediaHash = transInfo.hash || hashContainer.hash;
            const mediaId = transInfo.mediaId || hashContainer.id;

            try {
                const videoData = await fetchVideoData({
                    targetUrl: "https://kodikplayer.com/ftor",
                    type: hashContainer.type,
                    hash: mediaHash,
                    id: mediaId,
                    urlParams,
                    refererUrl: iframeUrl
                });

                populatedTranslations.push({
                    id: transInfo.id,
                    name: transInfo.name,
                    streams: parseStreams(videoData),
                    isDefault: transInfo.id === "0"
                });

                if (allSubtitles.length === 0) {
                    allSubtitles = parseSubtitles(videoData);
                }
            } catch (e) {
            }
        }

        return {
            translations: populatedTranslations,
            skipTimes,
            subtitles: allSubtitles,
        };
    },

    onEvent() {
    },

    closeSession() {
    }
};

async function fetchVideoData({targetUrl, type, hash, id, urlParams, refererUrl}) {
    const rawRef = urlParams.ref ? String(urlParams.ref) : "";
    let decodedRef = "";
    try {
        decodedRef = decodeURIComponent(rawRef.replace(/\+/g, " "));
    } catch (_) {
        decodedRef = rawRef;
    }

    const form = {
        hash,
        id,
        type,
        bad_user: "false",
        cdn_is_working: "true",
        info: "{}",
        d: urlParams.d ? String(urlParams.d) : "",
        d_sign: urlParams.d_sign ? String(urlParams.d_sign) : "",
        pd: urlParams.pd ? String(urlParams.pd) : "",
        pd_sign: urlParams.pd_sign ? String(urlParams.pd_sign) : "",
        ref: decodedRef,
        ref_sign: urlParams.ref_sign ? String(urlParams.ref_sign) : ""
    };

    const res = await bridge.http({
        url: targetUrl,
        method: "POST",
        headers: {
            "User-Agent": USER_AGENT,
            "Accept": "application/json, text/javascript, */*; q=0.01",
            "X-Requested-With": "XMLHttpRequest",
            "Origin": "https://kodikplayer.com",
            "Referer": refererUrl
        },
        form
    });

    if (res.status < 200 || res.status >= 300) {
        throw new Error(`Kodik API request failed with HTTP ${res.status} at ${targetUrl}`);
    }

    if (!res.body || !res.body.trim()) {
        throw new Error("Kodik API returned an empty response while fetching streams.");
    }

    let videoData;
    try {
        videoData = JSON.parse(res.body);
    } catch (e) {
        throw new Error(`Failed to decode Kodik API response: ${e.message}`);
    }

    if (videoData.error) {
        throw new Error(`Kodik API returned an error: ${videoData.error}`);
    }

    return videoData;
}

function parseStreams(videoData) {
    const links = videoData.links || {};
    const result = [];

    for (const [quality, variants] of Object.entries(links)) {
        const urls = (variants || []).map((variant) => {
            const src = variant.src || "";
            const decodedUrl = src.includes("mp4:hls:manifest") ? src : decryptUrl(src);
            return decodedUrl.startsWith("//") ? `https:${decodedUrl}` : decodedUrl;
        });

        if (urls.length > 0) {
            result.push({urls, quality});
        }
    }

    return result;
}

function parseSubtitles(videoData) {
    return (videoData.subtitles || []).map((subObj) => ({
        kind: "subtitles",
        label: subObj.language || "Unknown",
        language: subObj.language || "unk",
        src: subObj.src,
        isDefault: false
    }));
}

function parseTranslationsList(html) {
    const boxMatch = html.match(
        /<div[^>]+class=["'][^"']*\b(?:serial-translations-box|movie-translations-box)\b[^"']*["'][^>]*>[\s\S]*?<select[^>]*>([\s\S]*?)<\/select>/i
    );

    if (!boxMatch) {
        return [{id: "0", name: "default", mediaId: null, hash: null}];
    }

    const selectHtml = boxMatch[1];
    const optionRegex = /<option\b([^>]*)>([\s\S]*?)<\/option>/gi;
    const translations = [];
    let match;

    while ((match = optionRegex.exec(selectHtml)) !== null) {
        const attrs = match[1];
        const rawName = match[2].replace(/<[^>]*>/g, "").trim();

        const id = extractAttr(attrs, "data-id") || "0";
        const mediaId = extractAttr(attrs, "data-media-id") || null;
        const hash = extractAttr(attrs, "data-media-hash") || null;

        translations.push({
            id,
            name: decodeHtmlEntities(rawName),
            mediaId,
            hash
        });
    }

    return translations.length > 0
        ? translations
        : [{id: "0", name: "default", mediaId: null, hash: null}];
}

function extractAttr(attrsStr, attrName) {
    const regex = new RegExp(`\\b${attrName}\\s*=\\s*["']([^"']*)["']`, "i");
    const m = attrsStr.match(regex);
    return m && m[1].trim() ? m[1].trim() : "";
}

function decodeHtmlEntities(str) {
    return str
        .replace(/&amp;/g, "&")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&#039;/g, "'");
}

function parseUrlParams(html) {
    const quotedMatch = html.match(/var\s+urlParams\s*=\s*['"](\{[\s\S]*?\})['"]\s*;/);
    if (quotedMatch) {
        return JSON.parse(quotedMatch[1]);
    }

    const unquotedMatch = html.match(/var\s+urlParams\s*=\s*(\{[\s\S]*?\})\s*;/);
    if (unquotedMatch) {
        return JSON.parse(unquotedMatch[1]);
    }

    return {};
}

function parseHashContainer(html) {
    const typeMatch = html.match(/var\s*(?:type|video(?:Info)?\.type)\s*=\s*['"]([^'"]+)['"]/);
    const hashMatch = html.match(/(?:hash|video(?:Info)?\.hash)\s*=\s*['"]([^'"]+)['"]/);
    const idMatch = html.match(/(?:id|video(?:Info)?\.id)\s*=\s*['"]([^'"]+)['"]/);

    return {
        type: typeMatch ? typeMatch[1] : "",
        hash: hashMatch ? hashMatch[1] : "",
        id: idMatch ? idMatch[1] : ""
    };
}

function parseSkipSegments(html) {
    const match = html.match(/parseSkipButton\(\s*['"](.*?)['"]/);
    if (!match) return [];

    const skipStr = match[1];
    return skipStr
        .split(",")
        .map((segment) => {
            const rangeStr = segment.replace(/\[.*?\]/g, "");
            const range = rangeStr.split("-");
            if (range.length === 2) {
                return {
                    start: timeToSeconds(range[0]),
                    end: timeToSeconds(range[1])
                };
            }
            return null;
        })
        .filter(Boolean);
}

function timeToSeconds(timeStr) {
    const parts = timeStr.split(":").map((p) => parseInt(p, 10) || 0);
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    if (parts.length === 1) return parts[0];
    return 0;
}

function decryptUrl(crypted) {
    for (let rot = 0; rot <= 25; rot++) {
        const shifted = shiftString(crypted, rot);
        const padding = (4 - (shifted.length % 4)) % 4;
        const padded = shifted + "=".repeat(padding);
        try {
            const result = atob(padded);
            if (result.includes("mp4:hls:manifest")) {
                return result;
            }
        } catch (_) {
            continue;
        }
    }
    throw new Error("Failed to decrypt the stream URL.");
}

function shiftString(str, rot) {
    let out = "";
    for (let i = 0; i < str.length; i++) {
        const code = str.charCodeAt(i);
        if (code >= 65 && code <= 90) {
            out += String.fromCharCode(((code - 65 + rot) % 26) + 65);
        } else if (code >= 97 && code <= 122) {
            out += String.fromCharCode(((code - 97 + rot) % 26) + 97);
        } else {
            out += str[i];
        }
    }
    return out;
}