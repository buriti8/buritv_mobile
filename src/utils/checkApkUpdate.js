import { Alert, NativeModules, Platform } from 'react-native';
import { getJson } from './http';
import { GITHUB_RELEASES_URL } from '../constants/config';

const { BuriUpdater } = NativeModules;

// Evita consultas simultáneas (se llama al iniciar y al volver del background)
let busy = false;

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

/**
 * Busca la última release en GitHub y, si trae un .apk más nuevo que la
 * versión nativa instalada, ofrece descargarlo e instalarlo (el sistema
 * pide confirmación; es inevitable, Android no deja instalar en silencio).
 * Independiente de hot-updater: eso solo actualiza el bundle JS, esto es
 * para cuando cambia código nativo.
 */
export default async function checkApkUpdate() {
    if (busy || Platform.OS !== 'android' || !BuriUpdater) return;
    busy = true;

    try {
        const [release, localVersion] = await Promise.all([
            getJson(GITHUB_RELEASES_URL, {
                headers: { Accept: 'application/vnd.github+json' },
            }),
            BuriUpdater.getAppVersion(),
        ]);

        const asset = (release?.assets || []).find((a) => a.name?.endsWith('.apk'));
        if (!asset || !isNewer(release.tag_name, localVersion)) {
            busy = false;
            return;
        }

        const install = async () => {
            try {
                await BuriUpdater.downloadAndInstall(asset.browser_download_url, asset.name);
            } catch (error) {
                Alert.alert(
                    'Actualización',
                    'No se pudo descargar la actualización. Intenta de nuevo más tarde.',
                );
            } finally {
                busy = false;
            }
        };

        Alert.alert(
            'Hay una nueva versión de BuriTV',
            `Versión ${stripV(release.tag_name)} disponible. Se descargará e instalará (Android te pedirá confirmar la instalación).`,
            [
                { text: 'Ahora no', style: 'cancel', onPress: () => { busy = false; } },
                { text: 'Actualizar', onPress: install },
            ],
            {
                cancelable: true,
                onDismiss: () => { busy = false; },
            },
        );
    } catch (error) {
        busy = false;
        console.log('checkApkUpdate error:', error);
    }
}
