/**
 * Datos que se vuelven a pedir cada tanto (partidos, guía, streamers) casi
 * siempre llegan iguales. `share` devuelve lo anterior (el mismo objeto)
 * en todo lo que no cambió, así React no vuelve a pintar las filas ni
 * rehace las listas por una consulta que trajo lo mismo.
 */
export function share(prev, next) {
    if (prev === next) return prev;
    if (!prev || !next || typeof prev !== 'object' || typeof next !== 'object') return next;
    const isArr = Array.isArray(next);
    if (isArr !== Array.isArray(prev)) return next;
    const keys = Object.keys(next);
    let same = keys.length === Object.keys(prev).length;
    const out = isArr ? new Array(next.length) : {};
    for (const k of keys) {
        const v = share(prev[k], next[k]);
        out[k] = v;
        if (v !== prev[k] || !(k in prev)) same = false;
    }
    return same ? prev : out;
}
