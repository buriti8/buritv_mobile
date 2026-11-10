import { useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';
import { STREAMS_POLL_MS } from '../constants/config';
import { getStreams } from '../utils/streams';
import { share } from '../utils/stable';

const EMPTY = {};

/**
 * Streamers en vivo y su título: { [channelId]: estado } (utils/streams).
 * Se consulta cada STREAMS_POLL_MS con la app en primer plano y al volver a
 * ella. Si falla, se deja lo último que se tenía.
 */
export default function useStreams(channels) {
    const [byChannel, setByChannel] = useState(EMPTY);
    const channelsRef = useRef(channels);
    channelsRef.current = channels;
    const hasChannels = !!channels?.length;

    useEffect(() => {
        if (!hasChannels) return;
        let timer = null;
        let alive = true;
        const tick = async () => {
            clearTimeout(timer);
            try {
                const data = await getStreams(channelsRef.current);
                // Si no cambió nada, queda el mismo objeto y no se vuelve a pintar
                if (alive) setByChannel((prev) => (Object.keys(data).length ? share(prev, data) : EMPTY));
            } catch {}
            if (alive && AppState.currentState === 'active') timer = setTimeout(tick, STREAMS_POLL_MS);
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
    }, [hasChannels, channels]);

    return byChannel;
}
