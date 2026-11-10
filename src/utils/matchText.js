const pad = (n) => String(n).padStart(2, '0');

// "12:30 p. m." en la hora del equipo (sin depender de Intl)
export function clock(ms) {
    const d = new Date(ms);
    const h = d.getHours();
    return `${h % 12 || 12}:${pad(d.getMinutes())} ${h < 12 ? 'a. m.' : 'p. m.'}`;
}

// FotMob usa "HT" para el entretiempo
const minuteText = (m) => (m === 'HT' ? 'ET' : m);

/** "Man United 1-2 Aston Villa · 35’" o "Celta Vigo vs Levante · 12:30 p. m." */
export function matchText(match) {
    if (!match) return null;
    if (match.state === 'soon') return `${match.home} vs ${match.away} · ${clock(match.startsAt)}`;
    const score = match.score ? match.score.replace(/\s*-\s*/, '-') : 'vs';
    return [`${match.home} ${score} ${match.away}`, minuteText(match.minute)]
        .filter(Boolean)
        .join(' · ');
}
