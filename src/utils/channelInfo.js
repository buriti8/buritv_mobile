import { clock, matchText } from './matchText';

/**
 * Lo que se muestra debajo del nombre de cada canal, en este orden:
 *  1. el partido que está dando (FotMob),
 *  2. si es un streamer: "36k · título" u "Offline",
 *  3. el programa al aire según la guía (y el que sigue).
 * → { text, live (punto rojo), dim (texto apagado), next? } o null
 */

/** Espectadores abreviados: 100, 1.5k, 15k, 1.2M */
export function fmtViewers(n) {
    if (n < 1000) return String(n);
    const [div, unit] = n < 1e6 ? [1e3, 'k'] : [1e6, 'M'];
    const v = n / div;
    // Un decimal solo por debajo de 10 (1.5k, pero 15k)
    const r = v < 10 ? Math.floor(v * 10) / 10 : Math.floor(v);
    return `${r}${unit}`;
}

/** "36k · Jugando GTA…" / "Offline" */
export function streamText(s) {
    if (!s) return null;
    if (!s.live) return 'Offline';
    return [s.viewers != null && fmtViewers(s.viewers), s.title || 'En vivo'].filter(Boolean).join(' · ');
}

/** Lo que está dando el canal según la guía: "SportsCenter" (o "8:00 p. m.: …" si aún no empieza). */
export function epgNowText(e) {
    if (!e) return null;
    if (e.now) return e.now.title;
    if (e.next) return `${clock(e.next.start)}: ${e.next.title}`;
    return null;
}

/** El siguiente programa: "Sigue 8:00 p. m.: LaLiga". */
export function epgNextText(e) {
    if (!e?.now || !e.next) return null;
    return `Sigue ${clock(e.next.start)}: ${e.next.title}`;
}

export function channelInfo(match, stream, epg) {
    if (match) return { text: matchText(match), live: match.state === 'live', dim: match.state === 'soon' };
    if (stream) return { text: streamText(stream), live: !!stream.live, dim: !stream.live };
    const now = epgNowText(epg);
    if (now) return { text: now, live: false, dim: false, next: epgNextText(epg) };
    return null;
}

/** { [channelId]: info } de todos los canales */
export function buildChannelInfo(channels, nowPlaying, streams, epg) {
    const out = {};
    for (const ch of channels || []) {
        const info = channelInfo(nowPlaying?.[ch.id], streams?.[ch.id], epg?.[ch.id]);
        if (info) out[ch.id] = info;
    }
    return out;
}
