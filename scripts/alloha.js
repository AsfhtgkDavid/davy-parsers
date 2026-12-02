const USER_AGENT = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36";
const ACCEPT_LANG = "ru-RU,ru;q=0.9,en-US;q=0.8,en;q=0.7";
const ORIGIN = "https://alloha.yani.tv";
const FINGERPRINT_HASH = "d2c8a63ca1d2ac9885ddce7c8478f780d67a6bd9268d39342c35a19b6641260b";

const SCREEN_PROFILE = {
    screenW: 1920,
    screenH: 1080,
    windowW: 1920,
    windowH: 1080,
    pixelRatio: 1
};

if (typeof setTimeout === "undefined") {
    globalThis.setTimeout = (fn, ms) => {
        let handle = null;
        handle = setInterval(() => {
            clearInterval(handle);
            fn();
        }, ms);
        return handle;
    };
    globalThis.clearTimeout = (handle) => {
        clearInterval(handle);
    };
}

let activeWs = null;
let heartbeatTimer = null;
let heartbeatTick = 0;
let reconnectTimer = null;
let reconnectAttempts = 0;
let wsParams = null;
let lastConfigUpdateTime = 0;
let currentTtlMs = 120000;
let isClosing = false;
let duration = null;
let gotManifest = false;
let indexContent = {};

let state = {
    timeSec: 0,
    playing: true,
    resolution: "1080",
    audioId: "1",
    subtitleId: -1
};

let optionsHeaders = {
    "Connection": "keep-alive",
    "Accept": "*/*",
    "Access-Control-Request-Method": "GET",
    "Access-Control-Request-Headers": "accepts-controls,authorizations",
    "Origin": ORIGIN,
    "User-Agent": USER_AGENT,
    "Sec-Fetch-Mode": "cors",
    "Sec-Fetch-Site": "cross-site",
    "Sec-Fetch-Dest": "empty",
    "Referer": "",
    "Accept-Language": ACCEPT_LANG,
    "Accept-Encoding": "gzip",
};
let headers = {
    "Connection": "keep-alive",
    "Authorizations": "",
    "sec-ch-ua-platform": '"Linux"',
    "User-Agent": USER_AGENT,
    "sec-ch-ua": '"Not.A/Brand";v="8", "Chromium";v="158"',
    "Accepts-Controls": "",
    "sec-ch-ua-mobile": "?0",
    "Accept": "*/*",
    "Origin": ORIGIN,
    "Sec-Fetch-Site": "cross-site",
    "Sec-Fetch-Mode": "cors",
    "Sec-Fetch-Dest": "empty",
    "Referer": "",
    "Accept-Language": ACCEPT_LANG,
    "Accept-Encoding": "gzip",
};

let sessionContext = null;
let eventQueue = [];
const SENT_MGPO_MILESTONES = new Set();
const SENT_EVENT_PERCENTS = new Set();
const MGPO_MILESTONES = [0, 10, 30, 60, 97];
const EVENT_PERCENT_MILESTONES = [0, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100];

function moveHeaderAfter(headers, targetName, anchorName) {
    const targetIdx = headers.findIndex(([k]) => k.toLowerCase() === targetName.toLowerCase());
    if (targetIdx < 0) return;
    const [header] = headers.splice(targetIdx, 1);
    if (!anchorName) {
        headers.push(header);
        return;
    }
    const anchorIdx = headers.findIndex(([k]) => k.toLowerCase() === anchorName.toLowerCase());
    if (anchorIdx >= 0) {
        headers.splice(anchorIdx + 1, 0, header);
    } else {
        headers.push(header);
    }
}

bridge.setInterceptor((req) => {
    if (!req.url.includes("alloha.yani.tv")) {
        if (req.url.split("/").pop().split("?")[0] === "master.m3u8" && !gotManifest) {
            gotManifest = true;
            return indexContent;
        }
        return {preflight: {method: "OPTIONS"}};
    }
});

bridge.setNetworkInterceptor((req) => {
    if (req.url.includes("/ws/")) {
        const getHeader = (name) =>
            req.headers.find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1];

        const host = getHeader("host") || "alloha.yani.tv";
        const ua = getHeader("user-agent") || "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36";
        const origin = getHeader("origin") || "https://alloha.yani.tv";
        const wsKey = getHeader("sec-websocket-key");
        const wsVer = getHeader("sec-websocket-version") || "13";
        const lang = getHeader("accept-language") || "ru-RU,ru;q=0.9,en-US;q=0.8,en;q=0.7";

        const ordered = [
            ["Host", host],
            ["Connection", "Upgrade"],
            ["Pragma", "no-cache"],
            ["Cache-Control", "no-cache"],
            ["User-Agent", ua],
            ["Upgrade", "websocket"],
            ["Origin", origin],
            ["Sec-WebSocket-Version", wsVer],
            ["Accept-Encoding", "gzip, deflate, br, zstd"],
            ["Accept-Language", lang],
        ];

        if (wsKey) {
            ordered.push(["Sec-WebSocket-Key", wsKey]);
        }
        ordered.push(["Sec-WebSocket-Extensions", "permessage-deflate; client_max_window_bits"]);

        return {headers: ordered};
    } else if (!req.url.includes("alloha.yani.tv")) {
        if (req.method === "OPTIONS") {
            const hostIdx = req.headers.findIndex(([k]) => k.toLowerCase() === "host");
            if (hostIdx >= 0) {
                const [hostHeader] = req.headers.splice(hostIdx, 1);
                return {headers: [hostHeader, ...Object.entries(optionsHeaders)]};
            }
            return {headers: Object.entries(optionsHeaders)};
        }
        const hostIdx = req.headers.findIndex(([k]) => k.toLowerCase() === "host");
        if (hostIdx >= 0) {
            const [hostHeader] = req.headers.splice(hostIdx, 1);
            return {headers: [hostHeader, ...Object.entries(headers)]};
        }
        return {headers: Object.entries(headers)};
    }

    const clIndex = req.headers.findIndex(([k]) => k.toLowerCase() === "content-length");
    if (clIndex > 0) {
        const [clHeader] = req.headers.splice(clIndex, 1);
        req.headers.unshift(clHeader);
    }

    moveHeaderAfter(req.headers, "accept-language", "accept-encoding");
    const encIdx = req.headers.findIndex(([k]) => k.toLowerCase() === "accept-encoding");
    const langIdx = req.headers.findIndex(([k]) => k.toLowerCase() === "accept-language");
    if (encIdx >= 0 && langIdx >= 0) {
        const [langHeader] = req.headers.splice(langIdx, 1);
        req.headers.splice(langIdx < encIdx ? encIdx : encIdx + 1, 0, langHeader);
    }

    moveHeaderAfter(req.headers, "priority", null);

    if (req.url.includes("stat") || req.url.includes("events")) {
        const typeIdx = req.headers.findIndex(([k]) => k.toLowerCase() === "content-type");
        const secChUaIdx = req.headers.findIndex(([k]) => k.toLowerCase() === "sec-ch-ua");
        if (typeIdx >= 0 && secChUaIdx >= 0) {
            req.headers.splice(typeIdx, 1);
            req.headers.splice(typeIdx < secChUaIdx ? secChUaIdx : secChUaIdx + 1, 0, ["content-type", "application/x-www-form-urlencoded; charset=UTF-8"]);
        }
    } else if (req.url.includes("bnsi")) {
        const typeIdx = req.headers.findIndex(([k]) => k.toLowerCase() === "content-type");
        const acceptIdx = req.headers.findIndex(([k]) => k.toLowerCase() === "accept");
        if (typeIdx >= 0 && acceptIdx >= 0) {
            req.headers.splice(typeIdx, 1);
            req.headers.splice(typeIdx < acceptIdx ? acceptIdx : acceptIdx + 1, 0, ["content-type", "application/x-www-form-urlencoded; charset=UTF-8"]);
        }
    }
    return {headers: req.headers};
});

function decodeBorthSeed(seed) {
    return unscramble(reorderByBitWidth(reorderByBitDepth(seed)));
}

function buildRef(referer) {
    const ts = Math.floor(Date.now() / 1000) + 86400;
    const randHex = bridge.randomHex(12);
    const refHost = referer.endsWith("/") ? referer : `${referer}/`;
    return `s1.${ts}.${randHex}.${btoa(refHost)}`;
}

function buildUuidV4NoDashes() {
    const hex = bridge.randomHex(16).split("");
    hex[12] = "4";
    hex[16] = ["8", "9", "a", "b"][parseInt(hex[16], 16) % 4];
    return hex.join("");
}

function stopTelemetryTimers() {
    if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
    }
    heartbeatTick = 0;
}

function getStreamMetrics(resolutionStr) {
    const q = parseInt(resolutionStr, 10) || 720;
    if (q >= 1080) return {quality: 1080, width: 1920, height: 1080, bitrate: 5268859};
    if (q >= 720) return {quality: 720, width: 1280, height: 720, bitrate: 2390761};
    return {quality: 480, width: 854, height: 480, bitrate: 1267452};
}

function resolveManifestUrl(dto, audioId, resolution) {
    if (!dto || !Array.isArray(dto.hlsSource)) return null;
    const source = dto.hlsSource.find(s => String(s.audioId) === String(audioId))
        || dto.hlsSource.find(s => s.default)
        || dto.hlsSource[0];
    if (!source || !source.quality) return null;

    const entries = Object.entries(source.quality);
    const matched = entries.find(([q]) => String(q) === String(resolution)) || entries[0];
    return matched ? matched[1].split(" or ")[0].trim() : null;
}

function pushEvent(eventType, extra = {}, customAt = null) {
    if (!sessionContext) return;
    const at = customAt !== null ? customAt : Date.now();
    const metrics = getStreamMetrics(state.resolution);
    const audioTrack = sessionContext.audioMap[String(state.audioId)] || null;
    const subtitle = state.subtitleId >= 0 ? (sessionContext.subtitleList[state.subtitleId] || null) : null;

    eventQueue.push({
        url: null,
        manifestUrl: sessionContext.manifestUrl,
        currentTime: Number(Math.max(0, state.timeSec).toFixed(6)),
        duration: duration !== null ? duration : null,
        bufferLength: sessionContext.bufferLength,
        paused: !state.playing,
        audioTrack,
        quality: metrics.quality,
        subtitle,
        event_type: eventType,
        at,
        since: Math.max(0, at - sessionContext.playerInitAt),
        ...extra
    });
}

function enqueueStartupEvents(initAt, manifestLoadMs, segmentLoadMs) {
    const metrics = getStreamMetrics(state.resolution);
    const adStartAt = initAt + 1200 + Math.floor(Math.random() * 400);
    const viewStartAt = adStartAt + 25;
    const adEndAt = viewStartAt + 45;
    const playAt = adEndAt + 5;
    const readyAt = playAt + segmentLoadMs;
    const firstFrameAt = readyAt + 15;
    const playerStartupMs = viewStartAt - initAt;
    const userWaitMs = 250 + Math.floor(Math.random() * 120);

    const prevBuffer = sessionContext.bufferLength;
    const prevDuration = duration;
    const prevPaused = state.playing;

    sessionContext.bufferLength = 0;
    duration = null;
    state.playing = false;

    pushEvent("ad_block_start", {}, adStartAt);
    pushEvent("view_start", {
        fileChangeType: "initial",
        autoplay: false,
        resumeFrom: 0,
        startupQuality: metrics.quality,
        startupAudio: sessionContext.audioMap[String(state.audioId)] || null,
        startupBitrate: metrics.bitrate,
        startupFrameRate: 23.974,
        renderWidth: 881,
        renderHeight: 496
    }, viewStartAt);
    pushEvent("startup", {
        fileChangeType: "initial",
        playerStartupMs,
        manifestLoadMs,
        userWaitMs,
        bandwidthEstimate: metrics.bitrate,
        startupBitrate: metrics.bitrate
    }, viewStartAt + 1);
    pushEvent("play", {}, viewStartAt + 1);
    pushEvent("pause", {}, viewStartAt + 7);
    pushEvent("ad_block_end", {
        adDurationMs: 48,
        adDurationCumulativeMs: 48
    }, adEndAt);

    state.playing = prevPaused;
    pushEvent("play", {pauseDurationMs: 20}, playAt);

    duration = prevDuration || 1421;
    sessionContext.bufferLength = 4.01;
    const bwEstimate = Number((300000000 + Math.random() * 300000000).toFixed(8));

    pushEvent("playback_ready", {
        timeToPlaybackReadyMs: readyAt - playAt,
        bandwidthEstimate: bwEstimate
    }, readyAt);

    state.timeSec = 0.01;
    pushEvent("first_frame", {
        timeToFirstFrameMs: firstFrameAt - playAt,
        adDurationMs: 48,
        viewStartSource: "playing"
    }, firstFrameAt);
    pushEvent("file_load_complete", {
        fileChangeType: "initial",
        viewStartSource: "playing",
        totalFileChangeMs: firstFrameAt - initAt,
        backendMs: 420,
        manifestLoadMs,
        userWaitMs,
        playToFirstFrameMs: firstFrameAt - playAt,
        adDurationMs: 48,
        segmentLoadMs,
        autoplay: false
    }, firstFrameAt);

    sessionContext.bufferLength = prevBuffer;
}

function enqueueHeartbeat(customAt = null) {
    if (!sessionContext) return;
    const metrics = getStreamMetrics(state.resolution);
    const playedDelta = Number((9.85 + Math.random() * 0.25).toFixed(3));
    const baseBytes = metrics.quality >= 1080 ? 4500000 : (metrics.quality >= 720 ? 2200000 : 1300000);
    const bytesDelta = Math.floor(baseBytes * (0.85 + Math.random() * 0.4));
    sessionContext.bytesLoadedTotal += bytesDelta;
    sessionContext.bufferLength = Number((89 + Math.random() * 4).toFixed(3));

    pushEvent("heartbeat", {
        bandwidthEstimate: Number((350000000 + Math.random() * 250000000).toFixed(8)),
        droppedFrames: 0,
        droppedFramesDelta: 0,
        playedSecondsDelta: playedDelta,
        isBuffering: false,
        isSeeking: false,
        playbackRate: 1,
        currentBitrate: metrics.bitrate,
        currentFrameRate: 23.974,
        videoWidth: metrics.width,
        videoHeight: metrics.height,
        isUpscaling: metrics.width < SCREEN_PROFILE.screenW,
        rebufferCountSession: 0,
        rebufferTotalMsSession: 0,
        bytesLoadedTotal: sessionContext.bytesLoadedTotal,
        bytesLoadedDelta: bytesDelta
    }, customAt);
}

function checkEventPercentMilestones() {
    if (!sessionContext || duration === null || duration <= 0) return;
    const pct = Math.floor((state.timeSec / duration) * 100);
    for (const milestone of EVENT_PERCENT_MILESTONES) {
        if (pct >= milestone && !SENT_EVENT_PERCENTS.has(milestone)) {
            SENT_EVENT_PERCENTS.add(milestone);
            pushEvent("view_percent", {
                percent: milestone,
                watchTimeSec: Math.floor(state.timeSec)
            });
        }
    }
}

async function flushEventQueue() {
    if (!sessionContext || eventQueue.length === 0) return;

    const batch = eventQueue.splice(0, eventQueue.length);
    const payload = {
        token: sessionContext.token,
        domain: sessionContext.domain,
        loadId: sessionContext.lid,
        isTrailer: sessionContext.isTrailer,
        dropped: 0,
        playerInitAt: sessionContext.playerInitAt,
        clientSessionId: sessionContext.clientSessionId,
        clientRequestId: sessionContext.clientRequestId,
        env: {
            connectionType: "4g",
            downlink: 1.4,
            pixelRatio: SCREEN_PROFILE.pixelRatio,
            screenW: SCREEN_PROFILE.screenW,
            screenH: SCREEN_PROFILE.screenH
        },
        events: batch
    };

    try {
        await bridge.http({
            url: `${ORIGIN}/events`,
            method: "POST",
            headers: {
                "sec-ch-ua-platform": '"Linux"',
                "user-agent": USER_AGENT,
                "sec-ch-ua": '"Not.A/Brand";v="8", "Chromium";v="158"',
                "sec-ch-ua-mobile": "?0",
                "accept": "*/*",
                "origin": ORIGIN,
                "sec-fetch-site": "same-origin",
                "sec-fetch-mode": "cors",
                "sec-fetch-dest": "empty",
                "referer": sessionContext.iframeUrl,
                "accept-language": ACCEPT_LANG,
                "accept-encoding": "gzip, deflate, br",
                "priority": "u=4"
            },
            form: {
                token: sessionContext.token,
                payload: JSON.stringify(payload)
            }
        });
    } catch (_) {
    }
}

globalThis.parser = {
    async parse(iframeUrl, referer) {
        this.closeSession();
        isClosing = false;
        duration = null;

        const initAt = Date.now();

        const iframeRes = await bridge.http({
            url: iframeUrl,
            method: "GET",
            headers: {
                "sec-ch-ua": '"Not.A/Brand";v="8", "Chromium";v="158"',
                "sec-ch-ua-mobile": "?0",
                "sec-ch-ua-platform": '"Linux"',
                "upgrade-insecure-requests": "1",
                "user-agent": USER_AGENT,
                "accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/jxl,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7",
                "sec-fetch-site": "cross-site",
                "sec-fetch-mode": "navigate",
                "sec-fetch-user": "?1",
                "sec-fetch-dest": "iframe",
                "sec-fetch-storage-access": "active",
                "referer": referer,
                "accept-encoding": "gzip, deflate, br",
                "accept-language": ACCEPT_LANG,
                "priority": "u=0, i",
            }
        });

        if (iframeRes.status < 200 || iframeRes.status >= 300) {
            throw new Error(`Iframe HTTP ${iframeRes.status}`);
        }

        const seedMatch = iframeRes.body.match(/<meta[^>]+name=["']viewporti["'][^>]+content=["']([^"']+)["']/i);
        if (!seedMatch) throw new Error("Missing viewporti metadata");

        const fileListMatch = iframeRes.body.match(/const\s+fileList\s*=\s*JSON\.parse\(\s*(["'`])([\s\S]*?)\1\s*\)/);
        if (!fileListMatch) throw new Error("Missing fileList");

        const cleanJson = fileListMatch[2].replace(/\\"/g, '"').replace(/\\\\/g, "\\");
        const parsedFileList = JSON.parse(cleanJson);
        const activeId = parsedFileList.active.id;

        const extractFromBlock = (blockName, key) => {
            const blockMatch = iframeRes.body.match(new RegExp(`const\\s+${blockName}\\s*=\\s*\\{([\\s\\S]*?)\\};`));
            if (!blockMatch) return null;
            const fieldMatch = blockMatch[1].match(new RegExp(`\\b${key}\\s*:\\s*['"]([^'"]*)['"]`));
            return fieldMatch ? fieldMatch[1] : null;
        };

        const token = extractFromBlock("userParam", "token") || extractToken(iframeUrl);
        const refToken = extractFromBlock("userParam", "refToken") || buildRef(referer);
        const lid = extractFromBlock("userParam", "loadId") || bridge.randomHex(8);
        const domain = extractFromBlock("userParam", "domain") || encodeURIComponent(referer.endsWith("/") ? referer : `${referer}/`);

        const tokenMovie = extractFromBlock("movie", "id") || extractQueryParam(iframeUrl, "token_movie") || "";
        const movieTypeRaw = extractFromBlock("movie", "type") || "movie";
        const statType = movieTypeRaw.charAt(0) || "m";
        const isTrailer = movieTypeRaw === "trailer";
        const ms = 4100 + Math.floor(Math.random() * 900);

        try {
            await bridge.http({
                url: `${ORIGIN}/stat`,
                method: "POST",
                headers: {
                    "sec-ch-ua-platform": '"Linux"',
                    "x-requested-with": "XMLHttpRequest",
                    "user-agent": USER_AGENT,
                    "accept": "*/*",
                    "sec-ch-ua": '"Not.A/Brand";v="8", "Chromium";v="158"',
                    "sec-ch-ua-mobile": "?0",
                    "origin": ORIGIN,
                    "sec-fetch-site": "same-origin",
                    "sec-fetch-mode": "cors",
                    "sec-fetch-dest": "empty",
                    "referer": iframeUrl,
                    "accept-encoding": "gzip, deflate, br",
                    "accept-language": ACCEPT_LANG,
                    "priority": "u=1, i",
                },
                form: {
                    id: String(activeId),
                    token_movie: tokenMovie,
                    token,
                    domain,
                    type: statType,
                    ab: "true",
                    load: "links",
                    lid,
                    ms: String(ms)
                }
            });
        } catch (_) {
        }

        const borth = `${FINGERPRINT_HASH}|${decodeBorthSeed(seedMatch[1])}`;

        const bnsiRes = await bridge.http({
            url: `${ORIGIN}/bnsi/movies/${activeId}`,
            method: "POST",
            headers: {
                "sec-ch-ua-platform": '"Linux"',
                "sec-ch-ua": '"Not.A/Brand";v="8", "Chromium";v="158"',
                "sec-ch-ua-mobile": "?0",
                "x-requested-with": "XMLHttpRequest",
                "user-agent": USER_AGENT,
                "accept": "*/*",
                "borth": borth,
                "origin": ORIGIN,
                "sec-fetch-site": "same-origin",
                "sec-fetch-mode": "cors",
                "sec-fetch-dest": "empty",
                "accept-encoding": "gzip, deflate, br",
                "referer": iframeUrl,
                "accept-language": ACCEPT_LANG,
            },
            form: {
                token,
                av1: "true",
                autoplay: "0",
                _ref: refToken,
                lid,
                audio: "",
                subtitle: ""
            }
        });

        if (bnsiRes.status < 200 || bnsiRes.status >= 300) {
            throw new Error(`BNSI HTTP ${bnsiRes.status}`);
        }

        const dto = JSON.parse(bnsiRes.body);
        const defaultSource = dto.hlsSource.find(s => s.default) || dto.hlsSource[0];
        state.timeSec = 0;
        state.playing = true;
        state.resolution = defaultSource.quality["1080"]
            ? "1080"
            : (defaultSource.quality["720"] ? "720" : Object.keys(defaultSource.quality)[0]);
        state.audioId = defaultSource.audioId;
        state.subtitleId = (dto.tracks || []).findIndex(t => t.default);

        const activeManifestUrl = resolveManifestUrl(dto, state.audioId, state.resolution);

        let authHeader = null;
        const appScriptMatch = iframeRes.body.match(/<script[^>]+src=["']([^"']*app\.[^"']+)["']/i);
        if (appScriptMatch) {
            const scriptUrl = appScriptMatch[1].startsWith("http")
                ? appScriptMatch[1]
                : `${ORIGIN}/${appScriptMatch[1].replace(/^\.?\//, "")}`;
            const jsRes = await bridge.http({
                url: scriptUrl,
                headers: {"User-Agent": USER_AGENT, "Referer": iframeUrl}
            });
            const keyMatch = jsRes.body.match(/['"]([a-zA-Z0-9]{340,420})['"]/);
            if (keyMatch) authHeader = `Bearer ${keyMatch[1]}`;
        }

        let edgeHash = FINGERPRINT_HASH;
        const subtitleList = (dto.tracks || []).map(t => t.label);
        const audioMap = {};
        for (const s of dto.hlsSource) {
            audioMap[String(s.audioId)] = s.label;
        }

        sessionContext = {
            activeId,
            token,
            domain,
            iframeUrl,
            lid,
            statType,
            isTrailer,
            dto,
            playerInitAt: initAt,
            clientSessionId: buildUuidV4NoDashes(),
            clientRequestId: buildUuidV4NoDashes(),
            manifestUrl: activeManifestUrl,
            bytesLoadedTotal: 0,
            bufferLength: 22.5,
            audioMap,
            subtitleList
        };

        if (dto.pnr && dto.pnk) {
            edgeHash = await startWsSession(dto.pnr, dto.pnk) || FINGERPRINT_HASH;
        } else {
            throw new Error("Session is blocked or rate-limited by Alloha (no WS credentials in BNSI response)");
        }
        let streams = Object.entries(defaultSource.quality).map(([quality, rawUrls]) => ({
            quality,
            urls: rawUrls.split(" or ").map(u => u.trim())
        }));

        optionsHeaders["Referer"] = iframeUrl;
        headers["Referer"] = iframeUrl;
        headers["Accepts-Controls"] = edgeHash;
        headers["Authorizations"] = authHeader || "";

        gotManifest = true;
        const response = await bridge.http({
            url: streams.find(s => s.quality === state.resolution).urls[0],
            method: "GET",
            headers: {}
        });
        if (response.status < 200 || response.status >= 300) {
            throw new Error(`GET HTTP ${response.status}`);
        }

        gotManifest = false;
        indexContent.body = response.body;
        indexContent.status = response.status;
        indexContent.headers = Object.entries(response.headers);

        const guard = authHeader ? authHeader.replace("Bearer ", "").trim() : "";

        try {
            await bridge.http({
                url: `${ORIGIN}/stat`,
                method: "POST",
                headers: {
                    "sec-ch-ua-platform": '"Linux"',
                    "x-requested-with": "XMLHttpRequest",
                    "user-agent": USER_AGENT,
                    "accept": "*/*",
                    "sec-ch-ua": '"Not.A/Brand";v="8", "Chromium";v="158"',
                    "sec-ch-ua-mobile": "?0",
                    "origin": ORIGIN,
                    "sec-fetch-site": "same-origin",
                    "sec-fetch-mode": "cors",
                    "sec-fetch-dest": "empty",
                    "referer": iframeUrl,
                    "accept-encoding": "gzip, deflate, br",
                    "accept-language": ACCEPT_LANG,
                    "priority": "u=1, i",
                },
                form: {
                    id: String(activeId),
                    token_movie: tokenMovie,
                    token,
                    domain,
                    type: statType,
                    ab: "true",
                    load: "ready",
                    lid,
                    ms: Number(ms + Math.floor(Math.random() * 300)).toString()
                }
            });
        } catch (_) {
        }

        SENT_MGPO_MILESTONES.clear();
        SENT_EVENT_PERCENTS.clear();

        enqueueStartupEvents(initAt, 450, 900);
        await flushEventQueue();

        return {
            translations: dto.hlsSource.map(s => {
                return ({
                    id: s.audioId,
                    name: s.label,
                    isDefault: Boolean(s.default),
                    streams: Object.entries(s.quality).map(([quality, rawUrls]) => ({
                        quality,
                        urls: rawUrls.split(" or ").map(u => u.trim())
                    }))
                });
            }),
            skipTimes: (dto.skipTime || "").split(",").map(seg => {
                const [a, b] = seg.split("-").map(Number);
                return (!isNaN(a) && !isNaN(b)) ? {start: a, end: b} : null;
            }).filter(Boolean),
            subtitles: (dto.tracks || []).map(t => ({
                kind: t.kind,
                label: t.label,
                language: t.language,
                isDefault: Boolean(t.default),
                src: (guard && edgeHash) ? `${t.src}?t=${guard}&ac=${edgeHash}` : t.src
            })),
        };
    },

    onEvent(ev) {
        state.timeSec = ev.currentTime;
        if (ev.type === "RESUMED") {
            if (!state.playing) {
                state.playing = true;
                pushEvent("play", {pauseDurationMs: 500});
                sendWs("playback_start");
                sendWs("resumed");
            }
        } else if (ev.type === "PAUSED") {
            state.playing = false;
            pushEvent("pause");
            flushEventQueue().catch(() => {
            });
            sendWs("paused");
        } else if (ev.type === "SEEKED") {
            sendWs("seeked");
        } else if (ev.type === "TRACK_CHANGED") {
            const oldQuality = parseInt(state.resolution, 10) || 720;
            const newQuality = parseInt(ev.resolution, 10) || oldQuality;
            const qualityChanged = oldQuality !== newQuality;

            state.resolution = ev.resolution;
            state.audioId = ev.audioId;
            state.subtitleId = ev.subtitleId;

            if (sessionContext) {
                const nextManifest = resolveManifestUrl(sessionContext.dto, state.audioId, state.resolution);
                if (nextManifest && nextManifest !== sessionContext.manifestUrl) {
                    sessionContext.manifestUrl = nextManifest;
                    sessionContext.clientRequestId = buildUuidV4NoDashes();
                }

                if (qualityChanged) {
                    const metrics = getStreamMetrics(state.resolution);
                    pushEvent("quality_switch", {
                        qualityBefore: oldQuality,
                        qualityAfter: newQuality,
                        isUpscale: newQuality > oldQuality ? true : null,
                        isDownscale: newQuality < oldQuality ? true : null,
                        bandwidthEstimate: metrics.bitrate * 60
                    });
                    sessionContext.bufferLength = 7.52;
                    pushEvent("switch_complete", {
                        switchType: "quality",
                        switchToFirstFrameMs: 1150,
                        manifestLoadMs: 210,
                        segmentLoadMs: 940,
                        bandwidthEstimate: metrics.bitrate * 50
                    }, Date.now() + 1150);
                }
            }

            sendWs("playback_start");
            sendWs("resumed");
        } else if (ev.type === "DURATION_UPDATE") {
            duration = ev.duration;
            checkEventPercentMilestones();
        }
    },

    closeSession() {
        isClosing = true;
        if (reconnectTimer) {
            clearTimeout(reconnectTimer);
            reconnectTimer = null;
        }
        stopTelemetryTimers();
        if (activeWs) {
            try {
                activeWs.close(1000);
            } catch (_) {
            }
            activeWs = null;
        }
        wsParams = null;
        sessionContext = null;
        eventQueue = [];
    }
};

function sendWs(type) {
    if (!activeWs) return;
    try {
        activeWs.send({
            type,
            current_time: state.timeSec,
            resolution: state.resolution,
            track_id: state.audioId,
            speed: 1,
            subtitle: state.subtitleId,
            ts: Date.now()
        });
    } catch (_) {
    }
}

function startHeartbeat() {
    stopTelemetryTimers();

    heartbeatTimer = setInterval(() => {
        if (!activeWs || isClosing) return;

        if (lastConfigUpdateTime > 0 && Date.now() - lastConfigUpdateTime > currentTtlMs + 15000) {
            lastConfigUpdateTime = Date.now();
            try {
                activeWs.close(4000);
            } catch (_) {
            }
            return;
        }

        heartbeatTick++;

        if (state.playing) {
            state.timeSec += 10 + (Math.random() - 0.5) * 0.015;
            enqueueHeartbeat();
            checkEventPercentMilestones();
        }

        if (heartbeatTick % 3 === 1) {
            flushEventQueue().catch(() => {
            });

            if (state.playing) {
                if (duration !== null && duration > 0) {
                    const currentPercent = Math.floor((state.timeSec / duration) * 100);
                    for (const milestone of MGPO_MILESTONES) {
                        if (currentPercent >= milestone && !SENT_MGPO_MILESTONES.has(milestone)) {
                            SENT_MGPO_MILESTONES.add(milestone);
                            if (milestone === 0) {
                                sendMgpoStat().catch(() => {
                                });
                            }
                            sendMgpoStat(milestone).catch(() => {
                            });
                        }
                    }
                }
                sendWs("playing");
            }
        }
    }, 10000);
}

function scheduleReconnect() {
    if (isClosing || !wsParams) return;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    stopTelemetryTimers();
    activeWs = null;

    if (reconnectAttempts >= 30) return;
    const delay = Math.min(1000 * Math.pow(2, reconnectAttempts), 15000);
    reconnectAttempts++;

    reconnectTimer = setTimeout(() => {
        if (!isClosing && wsParams) {
            connectWs();
        }
    }, delay);
}

function connectWs(onInitialHash) {
    if (isClosing || !wsParams) return;
    if (activeWs) {
        try {
            activeWs.close(1000);
        } catch (_) {
        }
        activeWs = null;
    }

    const wsUrl = `${wsParams.pnr}?sid=${encodeURIComponent(wsParams.pnk)}&v=2.1&t=${Date.now()}`;
    activeWs = bridge.wsOpen(wsUrl, {
        "User-Agent": USER_AGENT,
        "Origin": ORIGIN,
        "Accept-Language": ACCEPT_LANG
    });

    activeWs.onopen = () => {
        reconnectAttempts = 0;
        sendWs("playback_start");
        if (state.playing) {
            sendWs("resumed");
        }
        startHeartbeat();
    };

    activeWs.onmessage = (ev) => {
        try {
            const msg = JSON.parse(ev.data);
            if (msg.type === "config_update" && msg.edge_hash) {
                lastConfigUpdateTime = Date.now();
                if (msg.ttl > 0) {
                    currentTtlMs = msg.ttl * 1000;
                }
                headers["Accepts-Controls"] = msg.edge_hash;
                if (onInitialHash) {
                    onInitialHash(msg.edge_hash);
                    onInitialHash = null;
                }
            }
        } catch (_) {
        }
    };

    activeWs.onerror = () => {
        if (onInitialHash) {
            onInitialHash(null);
            onInitialHash = null;
        }
        scheduleReconnect();
    };

    activeWs.onclose = (ev) => {
        if (onInitialHash) {
            onInitialHash(null);
            onInitialHash = null;
        }
        if (isClosing || (ev && ev.code === 1000)) return;
        scheduleReconnect();
    };
}

function startWsSession(pnr, pnk) {
    isClosing = false;
    wsParams = {pnr, pnk};
    reconnectAttempts = 0;
    lastConfigUpdateTime = 0;

    return new Promise((resolve) => {
        let settled = false;
        const finish = (hash) => {
            if (!settled) {
                settled = true;
                resolve(hash);
            }
        };

        const timer = setTimeout(() => finish(null), 6000);
        connectWs((hash) => {
            clearTimeout(timer);
            finish(hash);
        });
    });
}

async function sendMgpoStat(percent = null) {
    if (!sessionContext) return;

    const form = {
        id: String(sessionContext.activeId),
        token: sessionContext.token,
        domain: sessionContext.domain,
        url: sessionContext.iframeUrl,
        lid: sessionContext.lid,
        type: `${sessionContext.statType}gpo`,
        ab: "true",
        "info[wasm]": "true",
        "info[sw]": "false",
        "info[resolution][screenWidth]": String(SCREEN_PROFILE.screenW),
        "info[resolution][screenHeight]": String(SCREEN_PROFILE.screenH),
        "info[resolution][windowWidth]": String(SCREEN_PROFILE.windowW),
        "info[resolution][windowHeight]": String(SCREEN_PROFILE.windowH),
        "info[resolution][devicePixelRatio]": String(SCREEN_PROFILE.pixelRatio),
        "info[webSocket]": "true",
        "info[platform]": "Linux x86_64"
    };

    if (percent !== null) {
        form.percent = String(percent);
    }

    try {
        await bridge.http({
            url: `${ORIGIN}/stat`,
            method: "POST",
            headers: {
                "sec-ch-ua-platform": '"Linux"',
                "x-requested-with": "XMLHttpRequest",
                "user-agent": USER_AGENT,
                "accept": "*/*",
                "sec-ch-ua": '"Not.A/Brand";v="8", "Chromium";v="158"',
                "sec-ch-ua-mobile": "?0",
                "origin": ORIGIN,
                "sec-fetch-site": "same-origin",
                "sec-fetch-mode": "cors",
                "sec-fetch-dest": "empty",
                "referer": sessionContext.iframeUrl,
                "accept-language": ACCEPT_LANG,
                "accept-encoding": "gzip, deflate, br",
                "priority": "u=1, i",
            },
            form
        });
    } catch (_) {
    }
}

function extractToken(iframeUrl) {
    const match = iframeUrl.match(/[?&]token=([^&#]+)/);
    if (!match) throw new Error("Missing 'token' query parameter in iframe URL.");
    return decodeURIComponent(match[1]);
}

function extractQueryParam(url, name) {
    const match = url.match(new RegExp(`[?&]${name}=([^&#]+)`));
    return match ? decodeURIComponent(match[1]) : null;
}

function reorderByBitWidth(source) {
    const length = source.length;
    if (length <= 0) return source;

    let u = 0;
    while ((1 << u) < length) u++;

    const bucketIndex = (index) => {
        if (index === 0) return u;
        let g = 0;
        let value = index;
        while ((1 & value) === 0) {
            g++;
            value >>= 1;
        }
        return g;
    };

    const aj = new Array(u + 1).fill(0);
    for (let i = 0; i < length; i++) aj[bucketIndex(i)]++;

    const buckets = new Array(u + 1);
    let pos = 0;
    for (let i = 0; i <= u; i++) {
        buckets[i] = source.slice(pos, pos + aj[i]);
        pos += aj[i];
    }

    const pointers = new Array(u + 1).fill(0);
    const res = new Array(length);
    for (let i = 0; i < length; i++) {
        const b = bucketIndex(i);
        res[i] = buckets[b][pointers[b]++];
    }
    return res.join("");
}

function reorderByBitDepth(source) {
    const length = source.length;
    if (length <= 0) return source;

    let u = 0;
    while ((1 << u) < length) u++;

    const bucketIndex = (index) => {
        if (index === 0) return 0;
        let d = 0;
        let value = index;
        while (value > 0) {
            d++;
            value >>= 1;
        }
        return d;
    };

    const aj = new Array(u + 1).fill(0);
    for (let i = 0; i < length; i++) aj[bucketIndex(i)]++;

    const buckets = new Array(u + 1);
    let pos = 0;
    for (let i = u; i >= 0; i--) {
        buckets[i] = source.slice(pos, pos + aj[i]);
        pos += aj[i];
    }

    const pointers = new Array(u + 1).fill(0);
    const res = new Array(length);
    for (let i = 0; i < length; i++) {
        const b = bucketIndex(i);
        res[i] = buckets[b][pointers[b]++];
    }
    return res.join("");
}

function isPrime(n) {
    if (n < 2) return false;
    if (n % 2 === 0) return n === 2;
    for (let i = 3; i * i <= n; i += 2) {
        if (n % i === 0) return false;
    }
    return true;
}

function nextPrimeAtOrAbove(value) {
    let candidate = Math.max(1, value);
    while (!isPrime(candidate)) candidate++;
    return candidate;
}

function unscramble(source) {
    const length = source.length;
    if (length <= 1) return source;

    const modulus = nextPrimeAtOrAbove(length + 1);
    const visited = new Array(length).fill(false);
    const indexes = new Array(length);
    let filled = 0;
    let current = 0;

    while (filled < length) {
        current = (current + 2) % modulus;
        if (current < length && !visited[current]) {
            indexes[filled++] = current;
            visited[current] = true;
        }
    }

    const decoded = new Array(length);
    for (let i = 0; i < length; i++) {
        decoded[indexes[i]] = source[i];
    }
    return decoded.join("");
}