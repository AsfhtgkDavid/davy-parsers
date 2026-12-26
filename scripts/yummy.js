const PLAYER_ORIGIN = "https://yummyplayer.me";
const DEFAULT_REFERER = "https://yummyani.me/";
const B64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

let activeAesKeyHex = null;
let cachedMpd = null;
let directBase = null;

function base64ToBytes(b64) {
    const clean = b64.replace(/[^A-Za-z0-9+/]/g, "");
    const out = [];
    for (let i = 0; i < clean.length; i += 4) {
        const a = B64_CHARS.indexOf(clean[i]);
        const b = B64_CHARS.indexOf(clean[i + 1]);
        const c = i + 2 < clean.length ? B64_CHARS.indexOf(clean[i + 2]) : -1;
        const d = i + 3 < clean.length ? B64_CHARS.indexOf(clean[i + 3]) : -1;
        out.push((a << 2) | (b >> 4));
        if (c !== -1) out.push(((b & 15) << 4) | (c >> 2));
        if (d !== -1) out.push(((c & 3) << 6) | d);
    }
    return out;
}

function bytesToHex(bytes) {
    return bytes.map((b) => b.toString(16).padStart(2, "0")).join("");
}

function hexToBytes(hex) {
    const out = [];
    for (let i = 0; i < hex.length; i += 2) {
        out.push(parseInt(hex.slice(i, i + 2), 16));
    }
    return out;
}

function getQueryParam(url, names) {
    const qIdx = url.indexOf("?");
    if (qIdx === -1) return null;
    const query = url.slice(qIdx + 1).split("#")[0];
    for (const part of query.split("&")) {
        const [rawKey, rawVal = ""] = part.split("=");
        const key = decodeURIComponent(rawKey);
        if (names.includes(key)) {
            return decodeURIComponent(rawVal);
        }
    }
    return null;
}

function deriveAesKeyHex(kB64) {
    const raw = base64ToBytes(kB64);
    if (raw.length !== 32) {
        throw new Error(`Expected 32-byte key payload, got ${raw.length}`);
    }
    const salt = raw.slice(0, 16);
    const encKey = raw.slice(16, 32);
    // "yp-k1" in hex = 79702d6b31
    const maskHex = bridge.sha256Hex(bytesToHex(salt) + "79702d6b31").slice(0, 32);
    const mask = hexToBytes(maskHex);
    return bytesToHex(encKey.map((b, i) => b ^ mask[i]));
}

bridge.setInterceptor((req) => {
    // 1. Отдаём отфильтрованный manifest.mpd с нужным качеством и озвучкой
    if (cachedMpd && req.url.includes("/manifest.mpd")) {
        let body = cachedMpd;

        const targetHeight = getQueryParam(req.url, ["q"]);
        if (targetHeight && body.includes(`height="${targetHeight}"`)) {
            body = body.replace(
                /<Representation\b[^>]*mimeType="video\/mp4"[^>]*>[\s\S]*?<\/Representation>/g,
                (rep) => (rep.includes(`height="${targetHeight}"`) ? rep : "")
            );
        }

        const targetAlias = getQueryParam(req.url, ["a"]);
        if (targetAlias && body.includes(`value="alias:${targetAlias}"`)) {
            body = body.replace(
                /<AdaptationSet\b[^>]*contentType="audio"[^>]*>[\s\S]*?<\/AdaptationSet>/g,
                (set) => (set.includes(`value="alias:${targetAlias}"`) ? set : "")
            );
        }

        return {
            status: 200,
            headers: [["Content-Type", "application/dash+xml"]],
            body
        };
    }

    const isEncrypted = req.url.includes("/enc/");
    const isMediaHost =
        req.url.includes("tut-video.net") ||
        req.url.includes("dothe.bid") ||
        req.url.includes("noanime.download");

    if (!isMediaHost && !isEncrypted) return null;

    const headers = req.headers.filter(
        ([k]) => k.toLowerCase() !== "referer" && k.toLowerCase() !== "origin"
    );
    headers.push(["Referer", `${PLAYER_ORIGIN}/`]);
    headers.push(["Origin", PLAYER_ORIGIN]);

    let fixedUrl = req.url.split("?")[0];
    if (isEncrypted) {
        fixedUrl = fixedUrl.replace(/\/manifest\/[^/]+\//, "/");
    }

    const isDirect = directBase && fixedUrl.startsWith(directBase);
    if (!isDirect && fixedUrl.endsWith(".m4s")) {
        fixedUrl = fixedUrl.slice(0, -4) + ".bmp";
    }

    const result = { url: fixedUrl, headers };
    if (isEncrypted && activeAesKeyHex) {
        result.transform = {
            stripBmp: !isDirect,
            aesCtrKeyHex: activeAesKeyHex
        };
    }
    return result;
});

function extractSubtitles(mpdXml, mpdUrl, defaultSubTrackId) {
    const baseDir = mpdUrl.replace(/\/manifest\/[^/]+\/manifest\.mpd.*$/, "/");
    const subtitles = [];
    const setRegex = /<AdaptationSet[^>]*contentType="text"[^>]*>([\s\S]*?)<\/AdaptationSet>/g;
    let match;

    while ((match = setRegex.exec(mpdXml)) !== null) {
        const block = match[0];
        const langMatch = block.match(/lang="([^"]+)"/);
        const labelMatch = block.match(/<Label>([^<]+)<\/Label>/);
        const aliasMatch = block.match(/urn:yummy:alias"\s+value="alias:([^"]+)"/);
        const roleMatch = block.match(/urn:mpeg:dash:role:2011"\s+value="([^"]+)"/);
        const urlMatch = block.match(/<BaseURL>([^<]+)<\/BaseURL>/);
        if (!urlMatch) continue;

        const isForced = roleMatch && roleMatch[1] === "forced-subtitle";
        const baseLabel = labelMatch ? labelMatch[1] : "Subtitles";
        subtitles.push({
            kind: isForced ? "forced" : "subtitles",
            label: isForced ? `${baseLabel} (Надписи)` : baseLabel,
            language: langMatch ? langMatch[1] : "ru",
            src: baseDir + urlMatch[1],
            isDefault: Boolean(defaultSubTrackId && aliasMatch && aliasMatch[1] === defaultSubTrackId)
        });
    }
    return subtitles;
}

function mapToPlayerData(info, mirrorUrls, subtitles, audioParam, subsParam) {
    const tracks = info.tracks || [];
    const qualities = ["480", "720", "1080"].filter((q) =>
        tracks.some((t) => t.type === q)
    );
    const qualityList = qualities.length > 0 ? qualities : ["auto"];

    const audioTracks = tracks.filter(
        (t) => t.type === "original" || t.type === "voiceover" || t.type === "dub"
    );

    const translations = audioTracks.map((track) => {
        const alias = track.type === "original" ? "original" : track.id;
        const name = track.type === "original" ? "Оригинал" : (track.title || "Озвучка");

        const isDefault = audioParam
            ? (String(track.studio) === audioParam ||
                track.id === audioParam ||
                (audioParam === "original" && track.type === "original"))
            : subsParam
                ? track.type === "original"
                : (alias === info.default_audio || track.type === info.default_audio);

        const streams = qualityList.map((q) => ({
            quality: q,
            urls: mirrorUrls.map((u) =>
                q === "auto" ? `${u}?a=${alias}` : `${u}?q=${q}&a=${alias}`
            )
        }));

        return {
            id: alias,
            name,
            streams,
            isDefault
        };
    });

    if (translations.length > 0 && !translations.some((t) => t.isDefault)) {
        translations[0].isDefault = true;
    }

    const skipTimes = [];
    if (info.opening_length > 0) {
        skipTimes.push({
            start: Math.trunc(info.opening_start),
            end: Math.trunc(info.opening_start + info.opening_length)
        });
    }
    if (info.ending_length > 0) {
        skipTimes.push({
            start: Math.trunc(info.ending_start),
            end: Math.trunc(info.ending_start + info.ending_length)
        });
    }

    return { translations, skipTimes, subtitles };
}

globalThis.parser = {
    async parse(iframeUrl, referer) {
        const urlMatch = iframeUrl.match(/\/player\/(\d+)\/([^/?#]+)/);
        if (!urlMatch) {
            throw new Error(`Invalid YummyPlayer URL: ${iframeUrl}`);
        }
        const [, yummyId, episode] = urlMatch;
        const audioParam = getQueryParam(iframeUrl, ["default_audio", "audio", "dub"]);
        const subsParam = getQueryParam(iframeUrl, ["default_subs"]);
        const pageUrl = `${PLAYER_ORIGIN}/player/${yummyId}/${episode}`;

        const pageRes = await bridge.http({
            url: pageUrl,
            method: "GET",
            headers: {
                Referer: referer || DEFAULT_REFERER
            }
        });
        if (pageRes.status < 200 || pageRes.status >= 300) {
            throw new Error(`Failed to fetch player page: HTTP ${pageRes.status}`);
        }

        const tokenMatch = pageRes.body.match(
            /<meta\s+name=["']yp-token["']\s+content=["']([^"']+)["']/
        );
        if (!tokenMatch) {
            throw new Error("yp-token meta tag not found");
        }
        const token = tokenMatch[1].trim();

        const apiRes = await bridge.http({
            url: `${PLAYER_ORIGIN}/api/media/${yummyId}/episodes/${encodeURIComponent(episode)}`,
            method: "GET",
            headers: {
                Accept: "application/json",
                "X-Player-Token": token,
                Referer: pageUrl
            }
        });
        if (apiRes.status < 200 || apiRes.status >= 300) {
            throw new Error(`Failed to fetch episode data: HTTP ${apiRes.status}`);
        }

        const info = JSON.parse(apiRes.body);
        activeAesKeyHex = info.k ? deriveAesKeyHex(info.k) : null;
        directBase = info.bases && info.bases.length > 0 ? info.bases[info.bases.length - 1] : null;

        const relManifestPath = info.url.replace(/^https?:\/\/[^/]+\/data/, "");
        const mirrorUrls = info.bases && info.bases.length > 0
            ? info.bases.map((base) => base.replace(/\/$/, "") + relManifestPath)
            : [info.url];

        let subtitles = [];
        const mpdRes = await bridge.http({
            url: info.url,
            method: "GET",
            headers: {
                Referer: `${PLAYER_ORIGIN}/`,
                Origin: PLAYER_ORIGIN
            }
        });
        if (mpdRes.status < 200 || mpdRes.status >= 300) {
            throw new Error(`Failed to fetch manifest.mpd: HTTP ${mpdRes.status}`);
        }

        cachedMpd = mpdRes.body.replace(/<BaseURL>\.\.\/\.\.\/<\/BaseURL>/, "<BaseURL>./</BaseURL>");

        const defaultSubTrack = subsParam
            ? (info.tracks || []).find((t) => t.type === "subs" && String(t.studio) === subsParam)
            : null;
        subtitles = extractSubtitles(cachedMpd, info.url, defaultSubTrack ? defaultSubTrack.id : null);

        return mapToPlayerData(info, mirrorUrls, subtitles, audioParam, subsParam);
    },

    onEvent() {},

    closeSession() {
        activeAesKeyHex = null;
        cachedMpd = null;
        directBase = null;
    }
};