/**
 * Peticiones a servicios de afuera (guías, streamers) con tiempo límite
 * (fetch en Android no tiene uno propio). El tiempo cubre también la
 * lectura del cuerpo.
 */
export const BROWSER_UA =
    'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.0.0 Mobile Safari/537.36';

async function read(url, { method = 'GET', headers = {}, body, timeout = 20000 } = {}, how) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeout);
    try {
        const res = await fetch(url, {
            method,
            body,
            signal: ctrl.signal,
            headers: { 'User-Agent': BROWSER_UA, ...headers },
        });
        if (!res.ok) {
            const err = new Error(`HTTP ${res.status}`);
            err.status = res.status;
            throw err;
        }
        return await how(res);
    } finally {
        clearTimeout(timer);
    }
}

export const getText = (url, opts) => read(url, opts, (r) => r.text());
export const getJson = async (url, opts) => JSON.parse(await getText(url, opts));
export const getBytes = (url, opts) => read(url, opts, async (r) => new Uint8Array(await r.arrayBuffer()));

/** "a=1&b=2" (el URLSearchParams de React Native no acepta objetos) */
export const query = (obj) =>
    Object.entries(obj)
        .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
        .join('&');
