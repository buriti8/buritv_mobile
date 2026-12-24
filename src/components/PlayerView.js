import React, { useState, useEffect, useMemo, useRef } from 'react';
import { View, Text, ActivityIndicator, Pressable, Platform } from 'react-native';
import Video from 'react-native-video';
import { VLCPlayer } from 'react-native-vlc-media-player';
import { FontAwesome6 } from '@react-native-vector-icons/fontawesome6';
import { isTV } from '../constants/config';
import { C } from '../constants/colors';
import { styles } from '../styles/styles';
import WebPlayerView from './WebPlayerView';
import { getKickUrl, getTwitchUrl, getYouTubeUrl } from '../utils/streams';

// Buffer pensado para TV en vivo en equipos modestos: arranca rápido
// (2.5s), aguanta microcortes, y no acumula más de 30s (en vivo no sirve
// más y en un TV Box de 1 GB es memoria que se pierde). Sin buffer hacia
// atrás: en vivo no se retrocede.
const EXO_BUFFER = {
    minBufferMs: 10000,
    maxBufferMs: 30000,
    bufferForPlaybackMs: 2500,
    bufferForPlaybackAfterRebufferMs: 5000,
    backBufferDurationMs: 0,
    // Con poca memoria libre deja de llenar el buffer en vez de que el
    // sistema mate la app
    maxHeapAllocationPercent: 0.4,
    minBufferMemoryReservePercent: 0.2,
};
// Modo "internet lento": más reserva antes de arrancar y tras un corte, y
// reproducir unos segundos más atrás del vivo (más margen para descargar).
// El límite real lo pone la señal: si publica pocos segundos de video en
// vivo, no se puede guardar más que eso.
const EXO_BUFFER_SLOW = {
    ...EXO_BUFFER,
    minBufferMs: 20000,
    maxBufferMs: 50000,
    bufferForPlaybackMs: 5000,
    bufferForPlaybackAfterRebufferMs: 10000,
    live: { targetOffsetMs: 20000, minOffsetMs: 8000, maxOffsetMs: 40000 },
};
// Twitch, Kick y YouTube ofrecen varias calidades: ExoPlayer empieza suponiendo
// poca velocidad (se veía a 360p los primeros 12s). Con esto arranca en 1080p60
// y, si la red no da, baja solo.
const EXO_INITIAL_BITRATE = 12000000;
// VLC: caché de red más grande en modo lento (se agrega al final: manda)
const VLC_SLOW_OPTS = ['--network-caching=8000', '--live-caching=8000'];
// Al cambiar de canal u opción se espera este tiempo antes de montar el player
// nuevo: si se pasa rápido por varios, solo se abre el último (crear y cerrar
// un player por cada toque congela la app y a veces deja VLC sin audio).
const SWITCH_SETTLE_MS = 350;
// En el emulador de Android TV, VLC con el decodificador virtual va a unos
// 13 cuadros por segundo y con bloques: ahí decodifica por software. En
// equipos reales se deja el decodificador por hardware.
const VLC_DECODER =
    isTV && /^sdk_|emulator/i.test(Platform.constants?.Model ?? '')
        ? { hwDecoderEnabled: 0, hwDecoderForced: 0 }
        : null;
// Sin el "LIVE" propio de react-native-video: la app ya muestra el suyo
const EXO_CONTROLS_STYLES = { hideLiveBadge: true };
// Streamer sin transmitir: se reporta como señal caída (HTTP 404 de ExoPlayer),
// así la recuperación pasa directo a otra opción
const offlineError = name => ({ error: { errorCode: 2004, errorString: `${name}: no está en vivo` } });

/** Plataforma de la opción cuya señal HLS se pide al reproducir, o null. */
function nativeOf(source) {
    if (source?.twitch) return { name: 'Twitch', id: `twitch:${source.twitch}`, get: () => getTwitchUrl(source.twitch) };
    if (source?.kick) return { name: 'Kick', id: `kick:${source.kick}`, get: () => getKickUrl(source.kick) };
    if (source?.youtube)
        return { name: 'YouTube', id: `youtube:${source.youtube}`, get: () => getYouTubeUrl(source.youtube) };
    return null;
}

/**
 * Twitch, Kick y YouTube: la URL de su señal HLS se pide al reproducir (lleva un
 * permiso que vence), de nuevo en cada reintento (playerKey). Devuelve
 * { ready, url, fallback }: sin `ready` todavía se está pidiendo; `fallback`
 * = su API falló y se usa el reproductor embebido (WebView).
 */
function useNativeUrl(source, playerKey, onError) {
    const native = nativeOf(source);
    const key = native ? `${native.id}|${playerKey}` : null;
    const [res, setRes] = useState({ key: null, url: null, fallback: false });
    const onErrorRef = useRef(onError);
    onErrorRef.current = onError;
    useEffect(() => {
        if (!key) return;
        let cancelled = false;
        native
            .get()
            .then(url => {
                if (cancelled) return;
                setRes({ key, url, fallback: false });
                if (!url) onErrorRef.current?.(offlineError(native.name));
            })
            .catch(e => {
                if (cancelled) return;
                console.log(`[BuriTV] ${native.id}: ${e.message}; se usa el embebido`);
                setRes({ key, url: null, fallback: true });
            });
        return () => {
            cancelled = true;
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [key]);
    if (!key) return { ready: true, url: source?.url, fallback: false };
    return res.key === key ? { ready: true, url: res.url, fallback: res.fallback } : { ready: false };
}

/**
 * Reproduce la opción actual con el motor que decidió useStreamRecovery:
 *  - 'exo' → ExoPlayer (react-native-video), decodificación por hardware
 *  - 'vlc' → VLC, respaldo para formatos que ExoPlayer no soporta
 *  - 'web' → WebView para embeds
 * Twitch, Kick y YouTube van por ExoPlayer/VLC con su señal HLS (useNativeUrl).
 * Con React.memo: mostrar u ocultar los controles, o una consulta de la guía,
 * no vuelven a pasar por el reproductor.
 */
export default React.memo(PlayerView);

function PlayerView({
    channel,
    source,
    sourceIndex,
    engine,
    playerKey,
    paused,
    muted,
    background,
    vlcGlobalOpts,
    slowMode,
    maxBitRate,
    onBandwidth,
    status,
    quietReconnect,
    compact,
    onProgress,
    onPlaying,
    onPlaybackState,
    onAudioTracks,
    onError,
    onStopped,
    onRetry,
    onEmbedFallback,
}) {
    // Lo que realmente está montado: sigue al pedido, pero un cambio de
    // canal/opción espera a que se deje de cambiar. Reintentos y cambios de
    // motor de la misma señal son inmediatos.
    const [shown, setShown] = useState({ source, engine, playerKey });
    useEffect(() => {
        if (!source) return;
        const next = { source, engine, playerKey };
        if (shown.source?.url === source.url) {
            if (shown.engine !== engine || shown.playerKey !== playerKey) setShown(next);
            return;
        }
        const t = setTimeout(() => setShown(next), SWITCH_SETTLE_MS);
        return () => clearTimeout(t);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [source?.url, engine, playerKey]);

    const native = useNativeUrl(
        shown.source,
        shown.playerKey,
        settledError(shown, source, engine, playerKey, onError),
    );

    // Avisar a la recuperación si la opción va por el embebido de respaldo
    const shownUrl = shown.source?.url;
    const onEmbedRef = useRef(onEmbedFallback);
    onEmbedRef.current = onEmbedFallback;
    useEffect(() => {
        if (shownUrl && native.ready) onEmbedRef.current?.(shownUrl, !!native.fallback);
    }, [shownUrl, native.ready, native.fallback]);

    // La misma fuente para ExoPlayer mientras no cambie la señal: un objeto
    // nuevo en cada pintada se mandaba otra vez al reproductor nativo
    const exoUrl = native.ready && !native.fallback ? native.url : null;
    const adaptive = !!shown.source?.page;
    const exoSource = useMemo(
        () =>
            exoUrl
                ? {
                      uri: exoUrl,
                      type: /\.m3u8(\?|$)/i.test(exoUrl) ? 'm3u8' : undefined,
                      minLoadRetryCount: 3,
                      bufferConfig: {
                          ...(slowMode ? EXO_BUFFER_SLOW : EXO_BUFFER),
                          ...(adaptive && { initialBitrate: EXO_INITIAL_BITRATE }),
                      },
                  }
                : null,
        [exoUrl, slowMode, adaptive],
    );
    const shownVlcOpts = shown.source?.vlcOpts;
    // Las #EXTVLCOPT propias de la opción se pasan como opciones del media
    // (":clave=valor"): el prop `initOptions` de VLCPlayer no llega al nativo,
    // y así funcionan p. ej. audio-desync para señales con audio desfasado.
    const vlcSource = useMemo(
        () =>
            exoUrl
                ? {
                      uri: exoUrl,
                      ...VLC_DECODER,
                      // (el nativo descarta la última opción de la lista: se agrega una inocua al final)
                      ...(shownVlcOpts?.length && {
                          mediaOptions: [...shownVlcOpts.map(o => `:${o}`), ':no-sub-autodetect-file'],
                      }),
                  }
                : null,
        [exoUrl, shownVlcOpts],
    );
    const vlcInitOptions = useMemo(() => {
        const base = shownVlcOpts ? shownVlcOpts.map(o => `--${o}`) : vlcGlobalOpts;
        return slowMode ? [...(base || []), ...VLC_SLOW_OPTS] : base;
    }, [shownVlcOpts, vlcGlobalOpts, slowMode]);

    if (!source) return null;
    // Mientras el player viejo sigue montado, sus eventos no cuentan para la señal nueva
    const settled =
        shown.source?.url === source.url &&
        shown.engine === engine &&
        shown.playerKey === playerKey;
    const guard = fn => (fn ? (...args) => (settled ? fn(...args) : undefined) : undefined);
    onProgress = guard(onProgress);
    onPlaying = guard(onPlaying);
    onPlaybackState = guard(onPlaybackState);
    onAudioTracks = guard(onAudioTracks);
    onError = guard(onError);
    onStopped = guard(onStopped);
    // (al cambiar el modo lento, App llama a retry(): sube playerKey y el
    // player se rearma con el buffer/caché nuevos)
    const key = `${shown.engine}-${shown.source.url}-${shown.playerKey}`;
    // Twitch / Kick / YouTube: la señal que se pidió (o el embebido, si su API falló)
    const webUrl = native.fallback ? shown.source.page : shown.engine === 'web' ? shown.source.url : null;
    const streamReady = !!exoSource;

    return (
        <>
            {webUrl && (
                <WebPlayerView
                    key={key}
                    url={webUrl}
                    muted={muted}
                    onLoaded={onPlaying}
                    onError={onError}
                />
            )}

            {shown.engine === 'exo' && streamReady && (
                <Video
                    key={key}
                    style={styles.player}
                    source={exoSource}
                    resizeMode="contain"
                    maxBitRate={maxBitRate}
                    // Velocidad medida al descargar: alimenta la detección
                    // automática de internet lento (useSlowMode)
                    reportBandwidth={!!onBandwidth}
                    onBandwidthUpdate={onBandwidth}
                    paused={paused}
                    muted={muted}
                    playInBackground={background}
                    focusable={false}
                    shutterColor="transparent"
                    controlsStyles={EXO_CONTROLS_STYLES}
                    bufferingStrategy="DependingOnMemory"
                    progressUpdateInterval={1000}
                    onProgress={onProgress}
                    onReadyForDisplay={onPlaying}
                    onPlaybackStateChanged={onPlaybackState}
                    onAudioTracks={onAudioTracks}
                    onError={onError}
                    onEnd={onStopped}
                />
            )}

            {shown.engine === 'vlc' && streamReady && (
                <VLCPlayer
                    key={key}
                    style={styles.player}
                    source={vlcSource}
                    paused={paused}
                    muted={muted}
                    playInBackground={background}
                    onProgress={onProgress}
                    onError={onError}
                    onStopped={onStopped}
                    onEnd={onStopped}
                    initOptions={vlcInitOptions}
                />
            )}

            {/* Reconexión breve de la misma opción: solo un indicador discreto,
                sin tapar el video ni avisar (ver useDisplayStatus) */}
            {quietReconnect && !paused && (
                <View
                    style={[styles.quietSpinner, isTV && styles.quietSpinnerTV]}
                    pointerEvents="none"
                >
                    <ActivityIndicator size="small" color={C.text} />
                </View>
            )}

            {status !== 'playing' && !paused && (
                <StatusOverlay
                    status={status}
                    channel={channel}
                    sourceIndex={sourceIndex}
                    compact={compact}
                    onRetry={onRetry}
                />
            )}
        </>
    );
}

/** onError que solo cuenta si lo montado es lo que se pidió (como `guard`). */
function settledError(shown, source, engine, playerKey, onError) {
    const settled =
        !!source &&
        shown.source?.url === source.url &&
        shown.engine === engine &&
        shown.playerKey === playerKey;
    return settled ? onError : undefined;
}

function StatusOverlay({ status, channel, sourceIndex, compact, onRetry }) {
    const count = channel?.sources.length ?? 0;
    const optionText = count > 1 ? `Opción ${sourceIndex + 1} de ${count}` : null;

    if (compact) {
        // PiP: solo un indicador mínimo
        return (
            <View style={styles.statusOverlay} pointerEvents="none">
                {status === 'failed' ? (
                    <FontAwesome6
                        name="satellite-dish"
                        size={18}
                        color={C.textDim}
                        iconStyle="solid"
                    />
                ) : (
                    <ActivityIndicator color={C.accentSoft} />
                )}
            </View>
        );
    }

    if (status === 'failed') {
        return (
            <View style={[styles.statusOverlay, styles.statusOverlayDark]} pointerEvents="box-none">
                <View style={styles.statusIcon}>
                    <FontAwesome6
                        name="satellite-dish"
                        size={isTV ? 30 : 22}
                        color={C.warning}
                        iconStyle="solid"
                    />
                </View>
                <Text style={[styles.statusTitle, isTV && styles.statusTitleTV]}>
                    Señal no disponible
                </Text>
                <Text style={[styles.statusSub, isTV && styles.statusSubTV]}>
                    {count > 1
                        ? 'Ninguna opción responde. Seguimos intentando solos.'
                        : 'Seguimos intentando automáticamente.'}
                </Text>
                {!isTV && (
                    <Pressable onPress={onRetry} style={styles.retryBtn} hitSlop={8}>
                        <FontAwesome6
                            name="rotate-right"
                            size={14}
                            color={C.onContainer}
                            iconStyle="solid"
                        />
                        <Text style={styles.retryText}>Reintentar ahora</Text>
                    </Pressable>
                )}
            </View>
        );
    }

    return (
        <View style={styles.statusOverlay} pointerEvents="none">
            <ActivityIndicator size={isTV ? 'large' : 'small'} color={C.accentSoft} />
            <Text style={[styles.statusTitle, isTV && styles.statusTitleTV]}>
                {status === 'reconnecting' ? 'Reconectando…' : 'Conectando…'}
            </Text>
            {optionText && (
                <View style={styles.statusChip}>
                    <Text style={styles.statusChipText}>{optionText}</Text>
                </View>
            )}
        </View>
    );
}
