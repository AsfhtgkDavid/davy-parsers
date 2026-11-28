const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const ACCEPT_LANG = "ru-RU,ru;q=0.9,en-US;q=0.8,en;q=0.7";
const ORIGIN = "https://alloha.yani.tv";
const FINGERPRINT_HASH = "d2c8a63ca1d2ac9885ddce7c8478f780d67a6bd9268d39342c35a19b6641260b";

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
let reconnectTimer = null;
let reconnectAttempts = 0;
let wsParams = null;
let lastConfigUpdateTime = 0;
let currentTtlMs = 120000;
let isClosing = false;

let state = {
    timeSec: 0,
    playing: true,
    resolution: "1080",
    audioId: "1",
    subtitleId: -1
};

function decodeBorthSeed(seed) {
    return unscramble(reorderByBitWidth(reorderByBitDepth(seed)));
}

function buildRef(referer) {
    const ts = Math.floor(Date.now() / 1000) + 86400;
    const randHex = bridge.randomHex(12);
    const refHost = referer.endsWith("/") ? referer : `${referer}/`;
    return `s1.${ts}.${randHex}.${btoa(refHost)}`;
}

globalThis.parser = {
    async parse(iframeUrl, referer) {
        const iframeRes = await bridge.http({
            url: iframeUrl,
            method: "GET",
            headers: {
                "Referer": referer,
                "User-Agent": USER_AGENT,
                "Accept-Language": ACCEPT_LANG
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

        try {
            await bridge.http({
                url: `${ORIGIN}/stat`,
                method: "POST",
                headers: {
                    "User-Agent": USER_AGENT,
                    "Accept": "*/*",
                    "Accept-Language": ACCEPT_LANG,
                    "Referer": iframeUrl,
                    "Origin": ORIGIN,
                    "X-Requested-With": "XMLHttpRequest",
                    "Sec-GPC": "1",
                    "Sec-Fetch-Dest": "empty",
                    "Sec-Fetch-Mode": "cors",
                    "Sec-Fetch-Site": "same-origin",
                    "DNT": "1",
                    "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8"
                },
                form: {
                    id: String(activeId),
                    token_movie: tokenMovie,
                    token,
                    domain,
                    type: statType,
                    ab: "false",
                    load: "links",
                    lid,
                    ms: String(1100 + Math.floor(Math.random() * 900))
                }
            });
        } catch (_) {
        }

        const borth = `${FINGERPRINT_HASH}|${decodeBorthSeed(seedMatch[1])}`;

        const bnsiRes = await bridge.http({
            url: `${ORIGIN}/bnsi/movies/${activeId}`,
            method: "POST",
            headers: {
                "User-Agent": USER_AGENT,
                "Accept": "*/*",
                "Accept-Language": ACCEPT_LANG,
                "Referer": iframeUrl,
                "Origin": ORIGIN,
                "Borth": borth,
                "X-Requested-With": "XMLHttpRequest",
                "Sec-GPC": "1",
                "Sec-Fetch-Dest": "empty",
                "Sec-Fetch-Mode": "cors",
                "Sec-Fetch-Site": "same-origin",
                "DNT": "1",
                "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8"
            },
            form: {
                token,
                av1: "false",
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
        state.resolution = defaultSource.quality["1080"] ? "1080" : (defaultSource.quality["720"] ? "720" : Object.keys(defaultSource.quality)[0]);
        state.audioId = defaultSource.audioId;
        state.subtitleId = (dto.tracks || []).findIndex(t => t.default);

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
        if (dto.pnr && dto.pnk) {
            edgeHash = await startWsSession(dto.pnr, dto.pnk) || FINGERPRINT_HASH;
        }

        const headers = {
            "Accept": "*/*",
            "Origin": ORIGIN,
            "Referer": `${ORIGIN}/`,
            "User-Agent": USER_AGENT,
            "Accept-Language": ACCEPT_LANG,
            "Sec-Fetch-Dest": "empty",
            "Sec-Fetch-Mode": "cors",
            "Sec-Fetch-Site": "cross-site",
            "Accepts-Controls": edgeHash
        };
        if (authHeader) headers["Authorizations"] = authHeader;

        const guard = authHeader ? authHeader.replace("Bearer ", "").trim() : "";
        return {
            translations: dto.hlsSource.map(s => ({
                id: s.audioId,
                name: s.label,
                isDefault: Boolean(s.default),
                streams: Object.entries(s.quality).map(([quality, rawUrls]) => ({
                    quality,
                    urls: rawUrls.split(" or ").map(u => u.trim())
                }))
            })),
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
            headers
        };
    },

    onEvent(ev) {
        state.timeSec = ev.currentTime;
        if (ev.type === "RESUMED") {
            state.playing = true;
            sendWs("playback_start");
            sendWs("resumed");
        } else if (ev.type === "PAUSED") {
            state.playing = false;
            sendWs("paused");
        } else if (ev.type === "SEEKED") {
            sendWs("seeked");
        } else if (ev.type === "TRACK_CHANGED") {
            state.resolution = ev.resolution;
            state.audioId = ev.audioId;
            state.subtitleId = ev.subtitleId;
            sendWs("playback_start");
            sendWs("resumed");
        }
    },

    closeSession() {
        isClosing = true;
        if (reconnectTimer) clearTimeout(reconnectTimer);
        reconnectTimer = null;
        if (heartbeatTimer) clearInterval(heartbeatTimer);
        heartbeatTimer = null;
        if (activeWs) {
            try {
                activeWs.close(1000);
            } catch (_) {
            }
            activeWs = null;
        }
        wsParams = null;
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
    if (heartbeatTimer) clearInterval(heartbeatTimer);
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

        if (state.playing) {
            state.timeSec += 30;
            sendWs("playing");
        }
    }, 30000);
}

function scheduleReconnect() {
    if (isClosing || !wsParams) return;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    heartbeatTimer = null;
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
                bridge.emitHeaders({"Accepts-Controls": msg.edge_hash});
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

        const timer = setTimeout(() => finish(null), 2000);
        connectWs((hash) => {
            clearTimeout(timer);
            finish(hash);
        });
    });
}

function extractToken(iframeUrl) {
    const match = iframeUrl.match(/[?&]token=([^&#]+)/);
    if (!match) throw new Error("Missing 'token' query parameter in iframe URL.");
    return decodeURIComponent(match[1]);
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