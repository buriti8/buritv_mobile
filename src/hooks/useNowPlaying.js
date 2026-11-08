import { useEffect, useState } from 'react';
import { AppState } from 'react-native';
import { NOW_PLAYING_POLL_MS } from '../constants/config';
import { getNowPlaying } from '../utils/nowPlaying';

const EMPTY = {};

/**
 * Partido que está dando cada canal ahora: { [channelId]: partido }.
 * Se actualiza cada NOW_PLAYING_POLL_MS con la app en primer plano y al
 * volver a ella. Si falla, se deja lo último que se tenía.
 */
export default function useNowPlaying() {
    const [byChannel, setByChannel] = useState(EMPTY);

    useEffect(() => {
        let timer = null;
        let alive = true;
        const tick = async () => {
            clearTimeout(timer);
            try {
                const channels = await getNowPlaying();
                if (alive) setByChannel(Object.keys(channels).length ? channels : EMPTY);
            } catch {}
            if (alive && AppState.currentState === 'active') {
                timer = setTimeout(tick, NOW_PLAYING_POLL_MS);
            }
        };
        const sub = AppState.addEventListener('change', (next) => {
            if (next === 'active') tick();
            else clearTimeout(timer);
        });
        tick();
        return () => {
            alive = false;
            clearTimeout(timer);
            sub.remove();
        };
    }, []);

    return byChannel;
}
