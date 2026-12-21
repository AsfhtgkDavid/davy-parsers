const REFERER = "https://player.aksor.tv/"

const QUALITY_MAP = {
    q360: "360",
    q480: "480",
    q720: "720",
    q1080: "1080",
    q2k: "1440",
    q4k: "2160"
};

bridge.setInterceptor((req) => {
    return {headers: [...req.headers, ["Referer", REFERER]]}
})

function mapToPlayerData(raw) {
    const streams = Object.entries(raw.qualities || {})
        .filter(([_, url]) => Boolean(url))
        .map(([key, url]) => ({
            urls: [url],
            quality: QUALITY_MAP[key.toLowerCase()] ?? key.replace(/\D/g, "")
        }));

    const skipTimes = [];
    if (raw.opening_length > 0) {
        skipTimes.push({
            start: Math.trunc(raw.opening_start),
            end: Math.trunc(raw.opening_start + raw.opening_length)
        });
    }
    if (raw.ending_length > 0) {
        skipTimes.push({
            start: Math.trunc(raw.ending_start),
            end: Math.trunc(raw.ending_start + raw.ending_length)
        });
    }

    return {
        translations: [
            {
                id: String(raw.id),
                name: raw.is_subtitle ? `${raw.studio_name} (Субтитры)` : raw.studio_name,
                streams,
                isDefault: true
            }
        ],
        skipTimes,
        subtitles: []
    };
}

globalThis.parser = {
    async parse(iframeUrl) {
        const videoId = iframeUrl.split('/').pop().split('?')[0];
        const apiUrl = `https://player.aksor.tv/api/video/${videoId}`;

        const apiRes = await bridge.http({
            url: apiUrl,
            method: "GET"
        });

        if (apiRes.status < 200 || apiRes.status >= 300) {
            throw new Error(`Failed to fetch video data: HTTP ${apiRes.status}`);
        }

        const videoData = JSON.parse(apiRes.body);
        return mapToPlayerData(videoData);
    },

    onEvent() {
    },

    closeSession() {
    }
}