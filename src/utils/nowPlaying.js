/**
 * Qué partido está dando cada canal (datos de FotMob, vía buritv-fotmob-bridge).
 *
 *  - Guía (tvguide?country=co): qué canales pasan cada partido. FotMob la
 *    cachea 1 h, así que se pide cada GUIDE_TTL_MS.
 *  - Estado (matches?date=…): en vivo / minuto / marcador / terminado. Se
 *    pide solo si hay algún partido de nuestros canales a punto de empezar o
 *    en curso (si no, no se baja nada).
 *  - Se cruzan por id de partido. Equivalencias de canales: channelMap.js.
 *  - Si el puente falla, se sigue con lo último que se tenga (o nada). El
 *    puente puede estar dormido (Render free) y tardar en levantar, o avisar
 *    "todavía cargando" (503) mientras arranca atrás: FETCH_TIMEOUT_MS da
 *    margen para eso, y como con FotMob directo, un fallo no rompe nada.
 * Es la misma lógica de buritv_web/relay/nowPlaying.js.
 */
import { CHANNEL_MAP } from '../constants/channelMap';
import { NOW_PLAYING_BASE, NOW_PLAYING_BRIDGE_KEY } from '../constants/config';

const BASE = NOW_PLAYING_BASE;
const COUNTRY = 'co';
const TIMEZONE = 'America/Bogota';
// Colombia no tiene horario de verano: siempre UTC−5
const TZ_OFFSET_MS = -5 * 60 * 60 * 1000;
const GUIDE_TTL_MS = 30 * 60 * 1000;
const STATUS_TTL_MS = 60 * 1000;
const FETCH_TIMEOUT_MS = 30000;
// "Empieza HH:MM" desde este tiempo antes del inicio
const SOON_MS = 10 * 60 * 1000;
// Sin estado de FotMob: se da por terminado tras este tiempo desde el inicio
const FALLBACK_LENGTH_MS = 135 * 60 * 1000;
const WINDOW_AFTER_MS = 4 * 60 * 60 * 1000;

const norm = (s) =>
    String(s || '')
        .normalize('NFD')
        .replace(/[̀-ͯ]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9+]/g, '');

// liveTime.short trae marcas de dirección invisibles (U+200E)
const clean = (s) => (s ? String(s).replace(/[‎‏‪-‮]/g, '').trim() : null);

const BY_NAME = (() => {
    const m = new Map();
    Object.entries(CHANNEL_MAP).forEach(([id, names]) =>
        names.forEach((n) => {
            const k = norm(n);
            if (!m.has(k)) m.set(k, []);
            m.get(k).push(id);
        }),
    );
    return m;
})();

async function getJson(url) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
    try {
        const res = await fetch(url, {
            signal: ctrl.signal,
            headers: {
                Accept: 'application/json',
                'User-Agent': 'Mozilla/5.0 (BuriTV)',
                'X-Bridge-Key': NOW_PLAYING_BRIDGE_KEY,
            },
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return await res.json();
    } finally {
        clearTimeout(timer);
    }
}

const pad = (n) => String(n).padStart(2, '0');
const dateKey = (ms, offset) => {
    const d = new Date(ms + offset);
    return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`;
};

const state = {
    guide: [], // [{ id, start, home, away, league, channelIds }]
    guideAt: 0,
    status: new Map(), // matchId → { started, finished, cancelled, ongoing, score, minute }
    statusAt: 0,
    inflight: null,
};

async function refreshGuide() {
    const data = await getJson(
        `${BASE}/tvguide?country=${COUNTRY}&timezone=${encodeURIComponent(TIMEZONE)}`,
    );
    const guide = [];
    Object.values(data || {}).forEach((leagues) => {
        if (!Array.isArray(leagues)) return;
        leagues.forEach((L) =>
            (L.matches || []).forEach((m) => {
                const channelIds = new Set();
                (m.channels || []).forEach((c) =>
                    (BY_NAME.get(norm(c.name)) || []).forEach((id) => channelIds.add(id)),
                );
                if (!channelIds.size) return;
                guide.push({
                    id: m.id,
                    start: Date.parse(m.utcTime),
                    home: m.home?.shortName || m.home?.name || '',
                    away: m.away?.shortName || m.away?.name || '',
                    league: m.leagueName || L.leagueName || '',
                    channelIds: [...channelIds],
                });
            }),
        );
    });
    state.guide = guide;
    state.guideAt = Date.now();
}

const activeCandidates = (now) =>
    state.guide.filter((m) => now >= m.start - SOON_MS && now <= m.start + WINDOW_AFTER_MS);

async function refreshStatus(candidates) {
    const wanted = new Set(candidates.map((m) => m.id));
    const dates = new Set();
    candidates.forEach((m) => {
        dates.add(dateKey(m.start, TZ_OFFSET_MS));
        dates.add(dateKey(m.start, 0));
    });
    const status = new Map();
    let ok = false;
    for (const d of dates) {
        try {
            const data = await getJson(
                `${BASE}/matches?date=${d}&timezone=${encodeURIComponent(TIMEZONE)}`,
            );
            ok = true;
            (data?.leagues || []).forEach((L) =>
                (L.matches || []).forEach((m) => {
                    if (!wanted.has(m.id) || status.has(m.id)) return;
                    const s = m.status || {};
                    status.set(m.id, {
                        started: !!s.started,
                        finished: !!s.finished,
                        cancelled: !!s.cancelled,
                        ongoing: !!s.ongoing,
                        score:
                            s.scoreStr ||
                            (s.started ? `${m.home?.score ?? 0} - ${m.away?.score ?? 0}` : null),
                        minute: clean(s.liveTime?.short),
                    });
                }),
            );
        } catch {}
    }
    if (!ok) throw new Error('sin estado');
    state.status = status;
    state.statusAt = Date.now();
}

async function refresh() {
    const now = Date.now();
    if (now - state.guideAt > GUIDE_TTL_MS) {
        try {
            await refreshGuide();
        } catch {
            // Reintentar en unos minutos, no en cada consulta
            state.guideAt = now - GUIDE_TTL_MS + 5 * 60 * 1000;
        }
    }
    const candidates = activeCandidates(now);
    if (candidates.length && now - state.statusAt > STATUS_TTL_MS) {
        try {
            await refreshStatus(candidates);
        } catch {
            state.statusAt = now - STATUS_TTL_MS + 30 * 1000;
        }
    }
}

/** 'live' | 'soon' | null (no mostrar) */
function classify(m, now) {
    const s = state.status.get(m.id);
    if (s) {
        if (s.finished || s.cancelled) return null;
        if (s.ongoing || s.started) return 'live';
        return now >= m.start - SOON_MS ? 'soon' : null;
    }
    if (now < m.start - SOON_MS || now > m.start + FALLBACK_LENGTH_MS) return null;
    return now < m.start ? 'soon' : 'live';
}

function build(now) {
    const perChannel = new Map();
    activeCandidates(now).forEach((m) => {
        const kind = classify(m, now);
        if (!kind) return;
        m.channelIds.forEach((id) => {
            if (!perChannel.has(id)) perChannel.set(id, []);
            perChannel.get(id).push({ m, kind });
        });
    });
    const channels = {};
    perChannel.forEach((list, id) => {
        // Gana el que está en vivo; entre dos en vivo, el que empezó primero
        list.sort((a, b) =>
            a.kind === b.kind ? a.m.start - b.m.start : a.kind === 'live' ? -1 : 1,
        );
        const { m, kind } = list[0];
        const s = state.status.get(m.id);
        channels[id] = {
            matchId: m.id,
            home: m.home,
            away: m.away,
            league: m.league,
            state: kind,
            score: kind === 'live' ? s?.score ?? null : null,
            minute: kind === 'live' ? s?.minute ?? null : null,
            startsAt: m.start,
        };
    });
    return channels;
}

/** { [channelId]: partido } con lo que está dando cada canal ahora. */
export async function getNowPlaying() {
    if (!state.inflight) state.inflight = refresh().finally(() => (state.inflight = null));
    await state.inflight;
    return build(Date.now());
}
