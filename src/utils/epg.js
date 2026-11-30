/**
 * Programación de cada canal ("Ahora / Sigue").
 *
 *  Fuentes (epgMap.js dice cuáles usa cada canal, en orden de preferencia):
 *   - movistar: guía de Movistar TV Colombia (API JSON, todos los canales en
 *     una sola petición).
 *   - claro: guía de Claro Colombia (devportal.siba.com.co, una petición por
 *     canal). Servidor poco estable: a veces ni conecta.
 *   - tapkit: guía de Warner (TNT Sports), una petición por señal.
 *   - xmltv: archivos diarios de epgshare01.online (.xml.gz), para lo que no
 *     está en ninguna de las anteriores (DSports, TyC).
 *
 *  - Se va de fuente en fuente: a la siguiente solo se le pregunta por los
 *    canales que las anteriores no trajeron.
 *  - Lo armado se guarda en el equipo: al abrir la app se ve al instante, y
 *    los XMLTV (que pesan) no se vuelven a bajar antes de XMLTV_TTL_MS. Cuando
 *    toca, se bajan de fondo y por partes, sin frenar el resto ni la interfaz.
 *  - Si una fuente falla, se conserva lo último que dio y se reintenta tras
 *    RETRY_MS.
 * Es la misma lógica de buritv_web/relay/epg.js.
 *
 * getEpg() → { updatedAt, channels: { <tvg-id>: [{ start, stop, title }] } }
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { Inflate } from 'pako';
import { EPG_MAP } from '../constants/epgMap';
import { getBytes, getJson, query } from './http';

const LIVE_TTL_MS = 10 * 60 * 1000;
const XMLTV_TTL_MS = 6 * 60 * 60 * 1000;
const RETRY_MS = 5 * 60 * 1000;
// Un XMLTV que llega sin programas de algún canal se vuelve a pedir pasado esto
const XMLTV_RETRY_MS = 60 * 60 * 1000;
const CLARO_TIMEOUT_MS = 5000;
const KEEP_BEFORE_MS = 3 * 60 * 60 * 1000;
const KEEP_AFTER_MS = 30 * 60 * 60 * 1000;
const K_EPG = 'epgCache';
const K_XMLTV = (file) => `epgXmltv:${file}`;

const MOVISTAR_URL = 'https://contentapi-co.cdn.telefonica.com/33/default/es-CO/schedules';
const MOVISTAR_PAGE = 1000;
const CLARO_URL = 'http://devportal.siba.com.co/index.php?action=grilla';
const TAPKIT_URL = 'https://epg.tapkit.warnermedia.com/cloud-epg-schedule/schedule-sports';
const xmltvUrl = (file) => `https://epgshare01.online/epgshare01/epg_ripper_${file}.xml.gz`;

/** { tvg-id: [{ type, id, file? }] } */
const MAP = (() => {
    const map = {};
    for (const [tvgId, list] of Object.entries(EPG_MAP)) {
        map[tvgId] = list
            .map((s) => {
                const [type, ...rest] = String(s).split(':');
                if (type === 'movistar' || type === 'claro' || type === 'tapkit')
                    return rest[0] ? { type, id: rest.join(':') } : null;
                if (type === 'xmltv' && rest.length >= 2) return { type, file: rest[0], id: rest.slice(1).join(':') };
                return null;
            })
            .filter(Boolean);
    }
    return map;
})();

const windowNow = () => ({ from: Date.now() - KEEP_BEFORE_MS, to: Date.now() + KEEP_AFTER_MS });

/** Deja lo de la ventana, sin repetidos y ordenado por inicio. */
function tidy(list, { from, to }) {
    const seen = new Set();
    const out = [];
    for (const p of list) {
        if (!(p.title && p.stop > p.start && p.stop > from && p.start < to) || seen.has(p.start)) continue;
        seen.add(p.start);
        out.push(p);
    }
    return out.sort((a, b) => a.start - b.start);
}

// ── Movistar ──

async function fetchMovistar(pids) {
    const win = windowNow();
    const byPid = Object.fromEntries(pids.map((p) => [p, []]));
    for (let offset = 0; ; offset += MOVISTAR_PAGE) {
        const q = query({
            // Sin ca_deviceTypes: con ese filtro Movistar no devuelve Caracol (LCH2713)
            ca_channelmaps: '166|null',
            fields: 'Title,LiveChannelPid,Start,End',
            orderBy: 'START_TIME:a',
            filteravailability: 'false',
            starttime: Math.floor(win.from / 1000),
            endtime: Math.floor(win.to / 1000),
            livechannelpids: pids.join(','),
            offset,
            limit: MOVISTAR_PAGE,
        });
        const data = await getJson(`${MOVISTAR_URL}?${q}`, { headers: { Accept: 'application/json' } });
        const list = Array.isArray(data?.Content) ? data.Content : data?.Content?.List;
        if (!Array.isArray(list)) throw new Error('respuesta inesperada');
        for (const p of list) {
            byPid[p.LiveChannelPid]?.push({
                start: p.Start * 1000,
                stop: p.End * 1000,
                title: String(p.Title || '').trim(),
            });
        }
        if (list.length < MOVISTAR_PAGE) break;
    }
    for (const pid of pids) byPid[pid] = tidy(byPid[pid], win);
    return byPid;
}

// ── Claro ──

async function fetchClaro(id) {
    const win = windowNow();
    const data = await getJson(CLARO_URL, {
        method: 'POST',
        // Servidor inestable: si no conecta, que no frene a las demás fuentes
        timeout: CLARO_TIMEOUT_MS,
        headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
        body: query({ servicio: 9, ini: Math.floor(win.from / 1000), end: Math.floor(win.to / 1000), chn: id }),
    });
    if (!Array.isArray(data?.list)) throw new Error('respuesta inesperada');
    const ch = data.list.find((c) => String(c.id) === id);
    const list = (ch?.prog || []).map((p) => ({
        start: p.ini * 1000,
        stop: p.fin * 1000,
        title: String(p.nom || '').trim(),
    }));
    return tidy(list, win);
}

// ── Warner (TNT Sports) ──

// Argentina no tiene horario de verano: siempre UTC−3
const AR_OFFSET_MS = -3 * 60 * 60 * 1000;
const pad = (n) => String(n).padStart(2, '0');
const arDay = (ms) => {
    const d = new Date(ms + AR_OFFSET_MS);
    return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
};

async function fetchTapkit(feed) {
    const win = windowNow();
    const data = await getJson(`${TAPKIT_URL}?${query({ feed, from: arDay(win.from), to: arDay(win.to) })}`);
    const dto = data?.['com.turner.dmtla.schedule.dto.ScheduleDTO'];
    if (!Array.isArray(dto?.feeds)) throw new Error('respuesta inesperada');
    // Las horas vienen sin zona; la del día viene aparte ("-03:00")
    const offset = /^[+-]\d\d:\d\d$/.test(dto.offset || '') ? dto.offset : '-03:00';
    const shows = dto.feeds.find((f) => f.code === feed)?.shows || [];
    const list = shows.map((s) => {
        let title = String(s.originalTitle || '').trim() || String(s.title || '').trim();
        const franchise = String(s.franchiseName || '');
        if (/REPETICI/i.test(franchise)) title += ' (repetición)';
        else if (/DIFERIDO/i.test(franchise)) title += ' (diferido)';
        return { start: Date.parse(`${s.begin}${offset}`), stop: Date.parse(`${s.end}${offset}`), title };
    });
    return tidy(list, win);
}

// ── XMLTV ──

const unescape = (s) =>
    s
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
        .replace(/&amp;/g, '&');

// "20261108030000 +0000" → milisegundos
function xmltvTime(s) {
    const m = /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)?\s*(?:([+-])(\d\d)(\d\d))?/.exec(s);
    if (!m) return NaN;
    const utc = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0));
    const offset = m[7] ? (m[7] === '-' ? -1 : 1) * (+m[8] * 60 + +m[9]) : 0;
    return utc - offset * 60000;
}

// El hilo de JS es el mismo de la interfaz: el trabajo pesado (descomprimir
// y recorrer varios MB de XMLTV) se hace por partes, cediéndolo entre una y
// otra para que la app no se congele. Y el texto se recorre a medida que se
// descomprime, sin juntar nunca el archivo entero en memoria (son varios MB,
// que en un TV Box de 1 GB pesan).
const yieldJs = () => new Promise((resolve) => setTimeout(resolve, 0));
// Bytes comprimidos por paso (~13 KB de texto): cada paso ocupa el hilo unas
// decenas de milisegundos, así no se notan tirones en la lista ni en los controles
const GZ_STEP = 1024;

const attr = (tag, name) => {
    const i = tag.indexOf(` ${name}="`);
    if (i < 0) return '';
    const from = i + name.length + 3;
    return tag.slice(from, tag.indexOf('"', from));
};

/**
 * Lector de XMLTV por partes: feed(texto) va sacando los <programme> completos
 * de los canales pedidos y guarda solo el final sin cerrar para la siguiente.
 * Con indexOf y no con regex: en Hermes, una expresión regular sobre varios
 * MB tardaba minutos.
 */
function xmltvReader(wanted) {
    const win = windowNow();
    const out = {};
    let carry = '';
    let sawTv = false;
    return {
        feed(text) {
            const xml = carry + text;
            if (!sawTv && xml.length >= 512) {
                // Un aviso en HTML (límite de descargas…) no es una guía
                if (!/<tv[\s>]/.test(xml.slice(0, 4096))) throw new Error('no es un XMLTV');
                sawTv = true;
            }
            let pos = 0;
            for (;;) {
                const open = xml.indexOf('<programme', pos);
                if (open < 0) {
                    // Nada abierto: basta con conservar un posible "<programm" cortado
                    pos = Math.max(pos, xml.length - 10);
                    break;
                }
                const tagEnd = xml.indexOf('>', open);
                const close = tagEnd < 0 ? -1 : xml.indexOf('</programme>', tagEnd);
                if (close < 0) {
                    pos = open; // incompleto: se termina con la parte siguiente
                    break;
                }
                pos = close + 12;
                const tag = xml.slice(open, tagEnd);
                const channel = unescape(attr(tag, 'channel'));
                if (!wanted.has(channel)) continue;
                const start = xmltvTime(attr(tag, 'start'));
                const stop = xmltvTime(attr(tag, 'stop'));
                if (!(stop > win.from && start < win.to)) continue;
                const t0 = xml.indexOf('<title', tagEnd);
                const t1 = t0 < 0 || t0 > close ? -1 : xml.indexOf('>', t0);
                const t2 = t1 < 0 ? -1 : xml.indexOf('</title>', t1);
                const title = t2 < 0 || t2 > close ? '' : unescape(xml.slice(t1 + 1, t2).trim());
                (out[channel] ||= []).push({ start, stop, title });
            }
            carry = xml.slice(pos);
        },
        end() {
            if (!sawTv) throw new Error('no es un XMLTV');
            for (const ch of Object.keys(out)) out[ch] = tidy(out[ch], win);
            return out;
        },
    };
}

/** Programas de los canales pedidos: { canal: programas } */
async function fetchXmltv(file, wanted) {
    const buf = await getBytes(xmltvUrl(file), { timeout: 60000 });
    // Un aviso en HTML (límite de descargas, archivo que no existe…) no es una guía
    if (!(buf[0] === 0x1f && buf[1] === 0x8b)) throw new Error('no es un .gz');
    const reader = xmltvReader(wanted);
    const inf = new Inflate({ to: 'string' });
    let failure = null;
    inf.onData = (text) => {
        if (failure) return;
        try {
            reader.feed(text);
        } catch (e) {
            failure = e;
        }
    };
    for (let i = 0; i < buf.length && !failure; i += GZ_STEP) {
        inf.push(buf.subarray(i, i + GZ_STEP), i + GZ_STEP >= buf.length);
        if (inf.err) throw new Error(inf.msg || 'gzip inválido');
        await yieldJs();
    }
    if (failure) throw failure;
    return reader.end();
}

// ── Caché por fuente ──
// clave ("movistar:LCH2722", "claro:988", "xmltv:CO1") → { at, data }
// `at` es cuándo se pidió; si falló, se adelanta para reintentar a los RETRY_MS.

const cache = new Map();
const fresh = (key, ttl) => {
    const c = cache.get(key);
    return c && Date.now() - c.at < ttl;
};
const failed = (key, ttl) => cache.set(key, { at: Date.now() - ttl + RETRY_MS, data: cache.get(key)?.data });

// Canales que se le piden a cada archivo XMLTV
const XMLTV_WANTED = (() => {
    const byFile = {};
    for (const list of Object.values(MAP))
        for (const e of list) if (e.type === 'xmltv') (byFile[e.file] ||= new Set()).add(e.id);
    return byFile;
})();

async function loadXmltvSaved(file) {
    const key = `xmltv:${file}`;
    if (cache.has(key)) return;
    try {
        const saved = JSON.parse((await AsyncStorage.getItem(K_XMLTV(file))) || 'null');
        if (saved?.at && saved.data) cache.set(key, saved);
    } catch {}
}

async function ensure(entries) {
    const jobs = [];

    const pids = [...new Set(entries.filter((e) => e.type === 'movistar').map((e) => e.id))].filter(
        (id) => !fresh(`movistar:${id}`, LIVE_TTL_MS),
    );
    if (pids.length)
        jobs.push(
            fetchMovistar(pids)
                .then((byPid) => pids.forEach((id) => cache.set(`movistar:${id}`, { at: Date.now(), data: byPid[id] })))
                .catch((e) => {
                    console.log(`[BuriTV] guía movistar: ${e.message}`);
                    pids.forEach((id) => failed(`movistar:${id}`, LIVE_TTL_MS));
                }),
        );

    // Una petición por canal
    const single = { claro: fetchClaro, tapkit: fetchTapkit };
    for (const [type, fetchOne] of Object.entries(single)) {
        for (const id of new Set(entries.filter((e) => e.type === type).map((e) => e.id))) {
            const key = `${type}:${id}`;
            if (fresh(key, LIVE_TTL_MS)) continue;
            jobs.push(
                fetchOne(id)
                    .then((data) => cache.set(key, { at: Date.now(), data }))
                    .catch((e) => {
                        console.log(`[BuriTV] guía ${type} ${id}: ${e.message}`);
                        failed(key, LIVE_TTL_MS);
                    }),
            );
        }
    }

    // Los XMLTV pesan: aquí solo se toma lo guardado; los vencidos quedan
    // anotados y se bajan después, de fondo (loadXmltvLater)
    for (const file of new Set(entries.filter((e) => e.type === 'xmltv').map((e) => e.file))) {
        jobs.push(
            loadXmltvSaved(file).then(() => {
                if (!fresh(`xmltv:${file}`, XMLTV_TTL_MS)) xmltvQueue.add(file);
            }),
        );
    }

    await Promise.all(jobs);
}

// ── XMLTV de fondo ──
// Descomprimirlos toma varios segundos de CPU: se hace unos segundos después
// (sin competir con el arranque de la señal), de a uno, y sin frenar el resto
// de la guía. Al terminar se rearma la guía y se avisa a quien escucha.

const XMLTV_DELAY_MS = 6000;
const xmltvQueue = new Set();
let xmltvRunning = false;
const listeners = new Set();

/** Avisa cuando la guía cambia por su cuenta (llegó un XMLTV). Devuelve cómo dejar de escuchar. */
export function onEpgChange(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
}

function loadXmltvLater() {
    if (xmltvRunning || !xmltvQueue.size) return;
    xmltvRunning = true;
    setTimeout(async () => {
        try {
            for (const file of [...xmltvQueue]) {
                xmltvQueue.delete(file);
                const key = `xmltv:${file}`;
                try {
                    const wanted = XMLTV_WANTED[file] || new Set();
                    const next = await fetchXmltv(file, wanted);
                    // El archivo a veces llega sin programación de un canal (DSports: solo
                    // trae la lista de canales). Ese vacío no borra lo bueno que ya se tenía
                    // y se reintenta antes que a las 6 h.
                    const now = Date.now();
                    const prev = cache.get(key)?.data;
                    const data = { ...next };
                    let missing = false;
                    for (const id of wanted) {
                        if (next[id]?.some((p) => p.stop > now)) continue;
                        missing = true;
                        if (prev?.[id]?.some((p) => p.stop > now)) data[id] = prev[id];
                    }
                    const entry = { at: missing ? now - XMLTV_TTL_MS + XMLTV_RETRY_MS : now, data };
                    cache.set(key, entry);
                    AsyncStorage.setItem(K_XMLTV(file), JSON.stringify(entry)).catch(() => {});
                } catch (e) {
                    console.log(`[BuriTV] guía xmltv ${file}: ${e.message}`);
                    failed(key, XMLTV_TTL_MS);
                }
            }
            // Lo demás sigue vigente en la caché: esto solo rearma, sin red
            await refresh();
            listeners.forEach((fn) => fn(state));
        } catch (e) {
            console.log(`[BuriTV] guía: ${e.message}`);
        } finally {
            xmltvRunning = false;
        }
    }, XMLTV_DELAY_MS);
}

function programsOf(entry) {
    const c =
        entry.type === 'xmltv'
            ? cache.get(`xmltv:${entry.file}`)?.data?.[entry.id]
            : cache.get(`${entry.type}:${entry.id}`)?.data;
    const now = Date.now();
    return Array.isArray(c) && c.some((p) => p.stop > now) ? c : null;
}

// ── Armado ──

let state = { updatedAt: 0, channels: {} };
let loading = null;
let savedLoaded = false;

async function refresh() {
    const channels = {};
    let pending = Object.keys(MAP);
    for (let level = 0; pending.length; level++) {
        const entries = pending.map((id) => MAP[id][level]).filter(Boolean);
        if (!entries.length) break;
        await ensure(entries);
        pending = pending.filter((id) => {
            const entry = MAP[id][level];
            const list = entry && programsOf(entry);
            if (!list) return true;
            channels[id] = list;
            return false;
        });
    }
    // Sin nada nuevo para un canal: lo anterior, mientras le quede programación
    for (const id of pending) {
        if (state.channels[id]?.some((p) => p.stop > Date.now())) channels[id] = state.channels[id];
    }
    state = { updatedAt: Date.now(), channels };
    AsyncStorage.setItem(K_EPG, JSON.stringify(state)).catch(() => {});
    loadXmltvLater();
}

/** Lo guardado en el equipo (para mostrar algo al instante al abrir la app). */
export async function getSavedEpg() {
    if (!savedLoaded) {
        savedLoaded = true;
        try {
            const saved = JSON.parse((await AsyncStorage.getItem(K_EPG)) || 'null');
            if (saved?.channels && !state.updatedAt) state = { ...saved, updatedAt: 0 };
        } catch {}
    }
    return state;
}

/** La programación; se actualiza si tiene más de LIVE_TTL_MS. */
export async function getEpg() {
    await getSavedEpg();
    if (Date.now() - state.updatedAt >= LIVE_TTL_MS) {
        loading ||= refresh()
            .catch((e) => console.log(`[BuriTV] guía: ${e.message}`))
            .finally(() => {
                loading = null;
            });
        await loading;
    }
    return state;
}
