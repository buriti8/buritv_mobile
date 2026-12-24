import { useEffect, useState } from 'react';
import { AppState, DeviceEventEmitter, NativeModules, Platform } from 'react-native';
import { getJson } from './http';
import { GITHUB_RELEASES_URL } from '../constants/config';

const { BuriUpdater } = NativeModules;

// Tras volver de la ventana del sistema sin respuesta, se deja reintentar
const INSTALL_WAIT_MS = 25000;

/**
 * Actualización obligatoria por APK: busca la última release en GitHub y, si
 * trae un .apk más nuevo que la versión nativa instalada, App muestra
 * UpdateScreen en lugar de los canales hasta que se instale.
 * Independiente de hot-updater: eso solo actualiza el bundle JS, esto es
 * para cuando cambia código nativo.
 *
 * Fases: available → (permission) → downloading → installing; error si algo
 * falla. null = no hay nada que actualizar.
 */
let state = null;
let checking = false;
const listeners = new Set();

function setState(next) {
    state = next && { ...state, ...next };
    listeners.forEach((fn) => fn(state));
}

export function useApkUpdate() {
    const [value, setValue] = useState(state);
    useEffect(() => {
        listeners.add(setValue);
        setValue(state);
        return () => listeners.delete(setValue);
    }, []);
    return value;
}

const stripV = (v) => String(v || '').replace(/^v/i, '');

function parseVersion(v) {
    return stripV(v)
        .split('.')
        .map((n) => parseInt(n, 10) || 0);
}

/** true si remote > local (comparación numérica por partes, no por texto) */
function isNewer(remote, local) {
    const r = parseVersion(remote);
    const l = parseVersion(local);
    for (let i = 0; i < Math.max(r.length, l.length); i++) {
        const diff = (r[i] || 0) - (l[i] || 0);
        if (diff !== 0) return diff > 0;
    }
    return false;
}

/** Devuelve true si hay una actualización por APK pendiente. */
export default async function checkApkUpdate() {
    if (Platform.OS !== 'android' || !BuriUpdater) return false;
    if (state) return true;
    if (checking) return false;
    checking = true;

    try {
        const [release, localVersion] = await Promise.all([
            getJson(GITHUB_RELEASES_URL, {
                headers: { Accept: 'application/vnd.github+json' },
            }),
            BuriUpdater.getAppVersion(),
        ]);

        const asset = (release?.assets || []).find((a) => a.name?.endsWith('.apk'));
        if (!asset || !isNewer(release.tag_name, localVersion)) {
            BuriUpdater.cleanUp?.();
            return false;
        }

        setState({
            phase: 'available',
            version: stripV(release.tag_name),
            url: asset.browser_download_url,
            name: asset.name,
            size: asset.size,
            progress: 0,
        });
        return true;
    } catch (error) {
        console.log('checkApkUpdate error:', error);
        return false;
    } finally {
        checking = false;
    }
}

const ERRORS = {
    E_SPACE: 'No hay espacio suficiente. Libera un poco y vuelve a intentarlo.',
    E_CANCELLED: 'La instalación se canceló. Hay que actualizar para seguir usando la app.',
    E_INSTALL: 'No se pudo instalar la actualización.',
    E_SETTINGS: 'Activa en los ajustes que BuriTV pueda instalar apps y vuelve.',
};

/** Botón "Actualizar" (y "Reintentar"): descarga e instala. */
export async function startApkUpdate() {
    if (!state || state.phase === 'downloading' || state.phase === 'installing') return;

    // El JS puede llegar por hot-updater a un APK viejo, sin las funciones nuevas
    if (!BuriUpdater.install) {
        setState({ phase: 'downloading', progress: null });
        try {
            await BuriUpdater.downloadAndInstall(state.url, state.name);
            setState({ phase: 'available' });
        } catch (error) {
            setState({ phase: 'error', message: 'No se pudo descargar la actualización.' });
        }
        return;
    }

    let progressSub;
    let appSub;
    let timer;
    try {
        if (!(await BuriUpdater.canInstall())) {
            setState({ phase: 'permission' });
            return;
        }

        setState({ phase: 'downloading', progress: 0 });
        progressSub = DeviceEventEmitter.addListener('BuriUpdaterProgress', (e) =>
            setState({ progress: e.received / e.total }),
        );
        await BuriUpdater.download(state.url, state.size);

        setState({ phase: 'installing' });
        appSub = AppState.addEventListener('change', (next) => {
            clearTimeout(timer);
            if (next !== 'active') return;
            timer = setTimeout(
                () => setState({ phase: 'error', message: ERRORS.E_CANCELLED }),
                INSTALL_WAIT_MS,
            );
        });
        await BuriUpdater.install();
    } catch (error) {
        console.log('[BuriTV] Actualización:', error?.code, error?.message);
        if (error?.code === 'E_SAME_VERSION') {
            setState(null);
            return;
        }
        setState({
            phase: 'error',
            message: ERRORS[error?.code] || 'No se pudo descargar. Revisa tu internet.',
        });
    } finally {
        clearTimeout(timer);
        progressSub?.remove();
        appSub?.remove();
    }
}

/** Abre el permiso para instalar; al volver con él concedido, sigue sola. */
export function askInstallPermission() {
    const sub = AppState.addEventListener('change', async (next) => {
        if (next !== 'active') return;
        sub.remove();
        if (await BuriUpdater.canInstall()) startApkUpdate();
    });
    BuriUpdater.openInstallPermission().catch(() => {
        sub.remove();
        setState({ phase: 'error', message: ERRORS.E_SETTINGS });
    });
}
