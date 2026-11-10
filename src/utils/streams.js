/**
 * Streamers (Twitch, Kick, YouTube): si están en vivo y con qué título, y la
 * señal HLS de Twitch para reproducirla con ExoPlayer.
 *
 *  - Los streamers salen de la propia lista: toda opción cuya URL sea de
 *    Twitch, Kick o YouTube (la original, `page` si ya se pasó a nativa).
 *  - Twitch: API GraphQL pública de su web (todos los canales en una
 *    consulta). Kick: su API de canales. YouTube: la página /live del canal
 *    (pesa ~1,3 MB: se consulta cada STREAMS_YT_TTL_MS).
 *  - Si una consulta falla, se conserva lo último que dio.
 * Es la misma lógica de buritv_web/relay/streams.js.
 *
 * getStreams(channels) → { [tvg-id]: estado }   (en vivo si alguna opción lo está)
 *   estado = { platform, live, title, viewers, game, multi? }
 *   (multistream: viewers es la suma; multi = [{ platform, viewers }] por plataforma)
 */
import { STREAMS_POLL_MS, STREAMS_YT_TTL_MS } from '../constants/config';
import { getJson, getText, query } from './http';

const RETRY_MS = 60 * 1000;
// Client-ID público de la web de Twitch (el que usan streamlink, yt-dlp…)
const TWITCH_CLIENT_ID = 'kimne78kx3ncx6brgo4mv6wki5h1ko';
const TWITCH_GQL = 'https://gql.twitch.tv/gql';

// ── Qué streamer es cada URL ──
// (con regex: el URL de React Native no trae hostname ni searchParams)

/** { platform, handle } o null */
export function parseStreamUrl(raw) {
    const m = /^https?:\/\/(?:www\.|m\.)?([^/?#]+)([^?#]*)(\?[^#]*)?/i.exec(String(raw || '').trim());
    if (!m) return null;
    const host = m[1].toLowerCase();
    const parts = m[2].split('/').filter(Boolean);
    const param = (name) => {
        const p = new RegExp(`[?&]${name}=([^&]*)`).exec(m[3] || '');
        return p ? decodeURIComponent(p[1]) : null;
    };
    if (host === 'player.twitch.tv') {
        const c = param('channel');
        return c && /^\w{2,25}$/.test(c) ? { platform: 'twitch', handle: c.toLowerCase() } : null;
    }
    if (host === 'twitch.tv') {
        return parts.length === 1 && /^\w{2,25}$/.test(parts[0])
            ? { platform: 'twitch', handle: parts[0].toLowerCase() }
            : null;
    }
    if (host === 'player.kick.com' || host === 'kick.com') {
        return parts[0] && /^[\w-]{2,40}$/.test(parts[0]) ? { platform: 'kick', handle: parts[0].toLowerCase() } : null;
    }
    if (host === 'youtube.com' || host === 'youtu.be') {
        if (host === 'youtu.be' && parts[0]) return { platform: 'youtube', handle: `v:${parts[0]}` };
        if (parts[0] === 'watch' && param('v')) return { platform: 'youtube', handle: `v:${param('v')}` };
        if ((parts[0] === 'embed' || parts[0] === 'live') && parts[1] && parts[1] !== 'live_stream')
            return { platform: 'youtube', handle: `v:${parts[1]}` };
        if (parts[0]?.startsWith('@')) return { platform: 'youtube', handle: parts[0] };
        if ((parts[0] === 'channel' || parts[0] === 'c' || parts[0] === 'user') && parts[1])
            return { platform: 'youtube', handle: `${parts[0]}/${parts[1]}` };
    }
    return null;
}

/** Canal de Twitch de la URL, o null. */
export const twitchLogin = (url) => {
    const s = parseStreamUrl(url);
    return s?.platform === 'twitch' ? s.handle : null;
};

// ── Consultas ──

const twitchGql = (body) =>
    getJson(TWITCH_GQL, {
        method: 'POST',
        headers: { 'Client-ID': TWITCH_CLIENT_ID, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        timeout: 15000,
    });

/** { login: estado } de varios canales en una sola consulta */
async function fetchTwitch(logins) {
    const fields = logins
        .map((l, i) => `u${i}: user(login: "${l}") { stream { title type viewersCount game { name } } broadcastSettings { title } }`)
        .join(' ');
    const res = await twitchGql({ query: `query { ${fields} }` });
    if (!res?.data) throw new Error('respuesta inesperada');
    const out = {};
    logins.forEach((l, i) => {
        const user = res.data[`u${i}`];
        const st = user?.stream;
        const live = !!st && st.type === 'live';
        out[l] = {
            platform: 'twitch',
            live,
            title: (st?.title || user?.broadcastSettings?.title || '').trim() || null,
            viewers: live ? st.viewersCount ?? null : null,
            game: live ? st.game?.name ?? null : null,
        };
    });
    return out;
}

async function fetchKick(slug) {
    const d = await getJson(`https://kick.com/api/v2/channels/${encodeURIComponent(slug)}`, {
        // Cloudflare de Kick rechaza (403) un User-Agent de navegador si la
        // conexión no es de un navegador; el de OkHttp (el de Android) pasa
        headers: { Accept: 'application/json', 'User-Agent': 'okhttp/4.12.0' },
        timeout: 15000,
    });
    const ls = d?.livestream;
    const live = !!ls?.is_live;
    return {
        platform: 'kick',
        live,
        title: (ls?.session_title || '').trim() || null,
        viewers: live ? ls.viewer_count ?? null : null,
        game: live ? ls.categories?.[0]?.name ?? null : null,
    };
}

const htmlUnescape = (s) =>
    s
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&');

/** Lo que hay entre `before` y `after` (la primera vez que aparecen), o '' */
function between(text, before, after) {
    const i = text.indexOf(before);
    if (i < 0) return '';
    const from = i + before.length;
    const to = text.indexOf(after, from);
    return to < 0 || to - from > 500 ? '' : text.slice(from, to);
}

async function fetchYouTube(handle) {
    const url = handle.startsWith('v:')
        ? `https://www.youtube.com/watch?v=${encodeURIComponent(handle.slice(2))}`
        : `https://www.youtube.com/${handle}/live`;
    const html = await getText(url, {
        headers: { 'Accept-Language': 'es-419,es;q=0.9', Cookie: 'CONSENT=YES+1; SOCS=CAI' },
        timeout: 20000,
    });
    // Si el canal no está en vivo, /live lleva a la página del canal (sin video).
    // La página pesa más de 1 MB: se busca con indexOf (las regex de Hermes
    // sobre textos tan grandes son lentas).
    const canonical = between(html, '<link rel="canonical" href="', '"');
    const videoId = (/^https:\/\/(?:www|m)\.youtube\.com\/watch\?v=([\w-]{11})$/.exec(canonical) || [])[1] || null;
    const live = !!videoId && html.includes('"isLiveNow":true');
    // Sin directo, el video que aparece es uno viejo o programado: su título confundiría
    const title = live ? htmlUnescape(between(html, '<meta name="title" content="', '"')).trim() : '';
    // Página de escritorio: "originalViewCount":"40685". La de celular lo trae
    // como texto con las comillas escapadas (\x22): "42,876 personas mirando ahora"
    const viewers = live
        ? Number(between(html, '"originalViewCount":"', '"')) ||
          Number(between(html, 'viewCount\\x22:\\x7b\\x22content\\x22:\\x22', ' ').replace(/\D/g, '')) ||
          null
        : null;
    return { platform: 'youtube', live, title: title || null, viewers, game: null };
}

// ── Caché por streamer ("twitch:kaicenat") ──

const cache = new Map(); // clave → { at, data }
const ttlOf = (platform) => (platform === 'youtube' ? STREAMS_YT_TTL_MS : STREAMS_POLL_MS - 5000);
const fresh = (key, ttl) => {
    const c = cache.get(key);
    return c && Date.now() - c.at < ttl;
};
const failed = (key, ttl) => cache.set(key, { at: Date.now() - ttl + RETRY_MS, data: cache.get(key)?.data });

async function ensure(list) {
    const jobs = [];
    const logins = [...new Set(list.filter((s) => s.platform === 'twitch').map((s) => s.handle))].filter(
        (h) => !fresh(`twitch:${h}`, ttlOf('twitch')),
    );
    if (logins.length)
        jobs.push(
            fetchTwitch(logins)
                .then((byLogin) => logins.forEach((h) => cache.set(`twitch:${h}`, { at: Date.now(), data: byLogin[h] })))
                .catch((e) => {
                    console.log(`[BuriTV] streamers twitch: ${e.message}`);
                    logins.forEach((h) => failed(`twitch:${h}`, ttlOf('twitch')));
                }),
        );
    const single = { kick: fetchKick, youtube: fetchYouTube };
    const seen = new Set();
    for (const s of list) {
        const key = `${s.platform}:${s.handle}`;
        if (!single[s.platform] || seen.has(key) || fresh(key, ttlOf(s.platform))) continue;
        seen.add(key);
        jobs.push(
            single[s.platform](s.handle)
                .then((data) => cache.set(key, { at: Date.now(), data }))
                .catch((e) => {
                    console.log(`[BuriTV] streamers ${key}: ${e.message}`);
                    failed(key, ttlOf(s.platform));
                }),
        );
    }
    await Promise.all(jobs);
}

/** Estado de los streamers de la lista: { [tvg-id]: estado } */
export async function getStreams(channels) {
    const list = [];
    for (const ch of channels || []) {
        for (const src of ch.sources) {
            const s = parseStreamUrl(src.page || src.url);
            if (s) list.push({ channelId: ch.id, ...s });
        }
    }
    if (!list.length) return {};
    await ensure(list);
    const out = {};
    const liveBy = {}; // channelId → { 'plataforma:handle': estado } de las opciones en vivo
    for (const s of list) {
        const key = `${s.platform}:${s.handle}`;
        const data = cache.get(key)?.data;
        if (!data) continue;
        // El canal: la primera opción en vivo; si ninguna, la primera
        if (!out[s.channelId] || (data.live && !out[s.channelId].live)) out[s.channelId] = data;
        // (la misma cuenta en dos URLs cuenta una vez)
        if (data.live) (liveBy[s.channelId] ||= {})[key] = data;
    }
    // Multistream (p. ej. Twitch + YouTube a la vez): se suman los espectadores
    for (const [id, byKey] of Object.entries(liveBy)) {
        const lives = Object.values(byKey);
        if (lives.length < 2) continue;
        const counted = lives.filter((d) => d.viewers != null);
        out[id] = {
            ...out[id],
            viewers: counted.length ? counted.reduce((n, d) => n + d.viewers, 0) : null,
            multi: lives.map((d) => ({ platform: d.platform, viewers: d.viewers ?? null })),
        };
    }
    return out;
}

// ── Twitch HLS ──

const PLAYBACK_QUERY =
    'query PlaybackAccessToken($login: String!) { streamPlaybackAccessToken(channelName: $login, params: {platform: "web", playerBackend: "mediaplayer", playerType: "embed"}) { value signature } }';

/**
 * URL de la señal HLS del canal para ExoPlayer, o null si no está en vivo.
 * Se pide como reproductor "embed" (el del embebido oficial): así no trae el
 * anuncio inicial. El permiso vence a los ~20 min, pero solo hace falta para
 * abrir la señal: en cada reconexión se pide uno nuevo.
 */
export async function getTwitchUrl(login) {
    const res = await twitchGql({ query: PLAYBACK_QUERY, variables: { login } });
    const tok = res?.data?.streamPlaybackAccessToken;
    if (!tok?.value) return null;
    const url =
        `https://usher.ttvnw.net/api/channel/hls/${login}.m3u8?` +
        query({
            sig: tok.signature,
            token: tok.value,
            allow_source: 'true',
            allow_audio_only: 'true',
            playlist_include_framerate: 'true',
            player_backend: 'mediaplayer',
            // Solo H.264: no todos los equipos decodifican HEVC/AV1
            supported_codecs: 'avc1',
            p: Math.floor(Math.random() * 1e7),
        });
    try {
        const text = await getText(url, { timeout: 15000 });
        return text.includes('#EXTM3U') ? url : null;
    } catch (e) {
        // 404: el canal no está transmitiendo
        if (e.status === 404 || e.status === 403) return null;
        throw e;
    }
}
