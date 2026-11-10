import { useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';
import { EPG_POLL_MS, EPG_TICK_MS } from '../constants/config';
import { getEpg, getSavedEpg, onEpgChange } from '../utils/epg';
import { share } from '../utils/stable';

const EMPTY = {};

/** Programa al aire y el siguiente de cada canal: { [channelId]: { now, next } }. */
function current(guide, at) {
    const out = {};
    for (const [id, list] of Object.entries(guide)) {
        const i = list.findIndex((p) => p.stop > at);
        if (i < 0) continue;
        const now = list[i].start <= at ? list[i] : null;
        const next = now ? list[i + 1] ?? null : list[i];
        if (now || next) out[id] = { now, next };
    }
    return out;
}

/**
 * Programación de cada canal según la guía (utils/epg). La guía se pide cada
 * EPG_POLL_MS con la app en primer plano (y al volver a ella); "ahora / sigue"
 * se revisa cada EPG_TICK_MS, pero solo se vuelve a pintar cuando algún canal
 * cambió de programa. Al abrir la app se muestra al instante lo guardado.
 */
export default function useEpg() {
    const [byChannel, setByChannel] = useState(EMPTY);
    const guide = useRef(EMPTY);

    useEffect(() => {
        let timer = null;
        let alive = true;
        const recompute = () => {
            if (!alive) return;
            const next = current(guide.current, Date.now());
            setByChannel((prev) => (Object.keys(next).length ? share(prev, next) : EMPTY));
        };
        const apply = (data) => {
            if (!alive || !data?.channels) return;
            guide.current = data.channels;
            recompute();
        };
        const poll = async () => {
            clearTimeout(timer);
            try {
                apply(await getEpg());
            } catch {}
            if (alive && AppState.currentState === 'active') timer = setTimeout(poll, EPG_POLL_MS);
        };
        getSavedEpg().then(apply).catch(() => {});
        // La guía de algunos canales (XMLTV) llega después, de fondo
        const off = onEpgChange(apply);
        poll();
        const tick = setInterval(() => AppState.currentState === 'active' && recompute(), EPG_TICK_MS);
        const sub = AppState.addEventListener('change', (next) => {
            if (next === 'active') {
                recompute();
                poll();
            } else clearTimeout(timer);
        });
        return () => {
            alive = false;
            clearTimeout(timer);
            clearInterval(tick);
            off();
            sub.remove();
        };
    }, []);

    return byChannel;
}
