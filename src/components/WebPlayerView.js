import React, { useRef, useEffect, useCallback, useState } from 'react';
import { View, NativeModules, findNodeHandle } from 'react-native';
import { WebView } from 'react-native-webview';
import { isTV } from '../constants/config';
import { styles } from '../styles/styles';

const { BuriPip } = NativeModules;

/**
 * Reproduce canales tipo "web" (embeds/iframes) en un WebView.
 * Sirve tanto para URLs de embed directo (p. ej. …/embed/dsports-ar)
 * como para páginas con la señal en vivo (p. ej. ….html).
 *
 * AUTOPLAY_JS intenta dar play y desmutear automáticamente (clave en TV,
 * donde no hay touch):
 *  - Desmutea y reproduce cualquier <video> del frame principal,
 *    respetando el mute del usuario (window.__buriMuted).
 *  - Hace clic en overlays tipo "Click to Unmute" o botones de play.
 *  - Si la página no tiene <video> y solo contiene un iframe (p. ej.
 *    sudamericaplay), navega dentro del iframe para que el reproductor
 *    quede en el frame principal (en Android el JS inyectado no llega
 *    a iframes de otro origen).
 */
const AUTOPLAY_JS = `
(function () {
    var tries = 0;
    var timer = setInterval(function () {
        tries++;
        var wantMuted = !!window.__buriMuted;
        var vids = document.querySelectorAll('video');
        var playing = false;
        vids.forEach(function (v) {
            v.muted = wantMuted;
            v.volume = 1;
            if (v.paused) {
                var p = v.play();
                if (p && p.catch) p.catch(function () {});
            }
            if (!v.paused && v.muted === wantMuted) playing = true;
        });

        if (!playing) {
            // Overlays/botones típicos: "Click to Unmute", big play, etc.
            var sels = [
                '[class*="unmute" i]',
                '[id*="unmute" i]',
                '.jw-display-icon-container',
                '.vjs-big-play-button',
                '.plyr__control--overlaid',
                '[class*="play-btn" i]',
                '[class*="btn-play" i]',
            ].join(',');
            document.querySelectorAll(sels).forEach(function (el) {
                if (el.offsetParent === null) return; // oculto
                try { el.click(); } catch (e) {}
            });
        }

        // YouTube (watch normal, no embed): la Fullscreen API real requiere
        // un gesto de usuario genuino, así que no se puede disparar por script.
        // En su lugar movemos el player a un hijo directo de <body> (para que
        // quede fuera de cualquier stacking context de la página) y lo
        // forzamos a cubrir toda la pantalla, ocultando el resto.
        if (location.hostname.indexOf('youtube.com') !== -1) {
            var mp = document.getElementById('movie_player');
            if (mp && !mp.__buriFs) {
                mp.__buriFs = true;
                document.body.appendChild(mp);
                mp.style.cssText =
                    'position:fixed !important; top:0 !important; left:0 !important;' +
                    'width:100vw !important; height:100vh !important;' +
                    'z-index:2147483647 !important; background:#000 !important;';
                document.documentElement.style.overflow = 'hidden';
                document.body.style.overflow = 'hidden';
                Array.prototype.forEach.call(document.body.children, function (el) {
                    if (el !== mp) el.style.display = 'none';
                });

                var hideStyle = document.createElement('style');
                hideStyle.textContent =
                    '.ytp-mute-button, .ytp-unmute, .ytp-chrome-top,' +
                    '.ytp-pause-overlay, .ytp-ce-element, .ytp-endscreen-content' +
                    ' { display: none !important; }';
                document.head.appendChild(hideStyle);
            }
        }

        // Reproductor abierto como página principal (modo "main"): si se da
        // cuenta de que no está dentro de otra página, o no aparece el video,
        // la app pasa a la página limpia con el reproductor en un iframe.
        if (window.__buriMode === 'main' && !window.__buriFellBack) {
            var txt = (document.body && document.body.innerText) || '';
            if (/only works when embedded|remove sandbox|not allowed/i.test(txt) || (!vids.length && tries >= 18)) {
                window.__buriFellBack = true;
                try { window.ReactNativeWebView.postMessage('buri:fallback'); } catch (e) {}
            }
        }

        // Se entró a un iframe que solo funciona dentro de otra página: la app
        // lo abre en modo "main" (haciéndole creer que está dentro)
        if (!window.__buriMode && !window.__buriEmbedOnly &&
            /only works when embedded/i.test((document.body && document.body.innerText) || '')) {
            window.__buriEmbedOnly = true;
            try { window.ReactNativeWebView.postMessage('buri:embedonly:' + location.href); } catch (e) {}
        }

        // Sin <video> en el frame principal: si hay un único iframe que hace
        // de reproductor, entrar (lo hace la app, que así permite ese dominio:
        // el resto de las navegaciones a otros dominios se bloquean por ser
        // publicidad). En TV es imprescindible: el JS de la app no llega a
        // iframes de otro origen, y sin touch el video queda en pausa o mudo.
        // Cuenta solo los iframes visibles y grandes: thedaddy.li (ESPN
        // PREMIUM) envuelve el de la18hd.su junto a iframes ocultos de
        // tracking (crwdcntrl, javascript:false) que antes impedían el salto.
        // Se reintenta unos segundos por si el iframe lo agrega un script.
        if (!vids.length && tries >= 4 && tries <= 15 && !window.__buriMode) {
            var all = Array.prototype.filter.call(
                document.querySelectorAll('iframe[src^="http"]'),
                function (f) { return f.src !== location.href; }
            );
            var vw = window.innerWidth || 1, vh = window.innerHeight || 1;
            var big = all.filter(function (f) {
                var r = f.getBoundingClientRect();
                var cs = getComputedStyle(f);
                return cs.display !== 'none' && cs.visibility !== 'hidden' &&
                    r.width * r.height >= vw * vh * 0.2;
            });
            var target = big.length === 1 ? big[0] : (all.length === 1 ? all[0] : null);
            if (target) {
                clearInterval(timer);
                try { window.ReactNativeWebView.postMessage('buri:jump:' + target.src); } catch (e) {}
                return;
            }
        }

        // No se detiene aunque ya esté "playing": algunos reproductores
        // (p. ej. YouTube) vuelven a mutear el video por su cuenta pasado
        // un rato, así que seguimos corrigiendo el estado indefinidamente.
    }, 700);
})();
true;
`;

// ── Reproductores anidados que solo aceptan a la página que los envuelve ──
// Algunas páginas (TYC SPORTS opción 2, thedaddy.li) solo envuelven el
// reproductor de otro dominio (dembed.st) y lo rodean de publicidad: en la
// app se desplegaba un anuncio gigante que tapaba todo. Ese reproductor exige
// que lo pida la página original (Referer) y estar dentro de un iframe, y
// como es de otro dominio el JS de la app no llega a él (sin sonido).
// Se detecta probando el iframe con y sin la página original como Referer, y:
//  1. "main": se abre el reproductor como página principal (su HTML pedido
//     con el Referer correcto y su propia dirección como base), haciéndole
//     creer que está dentro de la página original. Sin anuncios de la
//     envoltura y con el JS de la app activando el sonido.
//  2. "wrap": si se da cuenta, una página limpia (con la dirección de la
//     original) que solo contiene el iframe del reproductor: sin la
//     publicidad, aunque el sonido puede quedar en su botón.
const BROWSER_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Linux; Android 13; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'es-ES,es;q=0.9',
};
const originOf = u =>
  (String(u).match(/^https?:\/\/[^/?#]+/i) || [''])[0].toLowerCase();
const hostOf = u =>
  originOf(u)
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '');
// Embeds conocidos que funcionan tal cual: no hace falta revisarlos
const SKIP_PROBE = /(^|\.)(youtube\.com|youtu\.be|twitch\.tv|kick\.com)$/i;

// Solo se recuerdan las páginas sin nada que arreglar: las demás se vuelven a
// pedir cada vez (algunas traen en el HTML un token que vence, p. ej. la18hd)
const lockedCache = new Map(); // url → null

async function get(url, referer) {
  try {
    const r = await fetch(url, {
      headers: referer
        ? { ...BROWSER_HEADERS, Referer: referer }
        : BROWSER_HEADERS,
    });
    return { status: r.status, text: r.ok ? await r.text() : '' };
  } catch {
    return { status: 0, text: '' };
  }
}

async function findLockedPlayer(url) {
  if (lockedCache.has(url)) return lockedCache.get(url);
  const outer = originOf(url);
  if (!outer || SKIP_PROBE.test(hostOf(url))) return null;
  const page = await get(url, `${outer}/`);
  if (!page.text) return null; // sin respuesta: no se recuerda
  const frames = [
    ...page.text.matchAll(
      /<iframe\b([^>]*)\bsrc\s*=\s*["']([^"']+)["']([^>]*)>/gi,
    ),
  ]
    .map(m => ({
      src: m[2].replace(/&amp;/g, '&').replace(/^\/\//, 'https://'),
      fs: /allowfullscreen/i.test(m[1] + m[3]),
    }))
    .filter(x => /^https?:\/\//i.test(x.src) && hostOf(x.src) !== hostOf(url))
    .slice(0, 3);
  // Un único iframe de otro dominio con pantalla completa: es el
  // reproductor y la página solo lo envuelve (thedaddy.li dejó de exigir
  // el Referer, pero sigue rodeándolo de publicidad, y abrirlo suelto da
  // "This player only works when embedded").
  const onlyPlayer = frames.filter(x => x.fs).length === 1;
  for (const { src: f, fs } of frames) {
    const [own, foreign] = await Promise.all([
      get(f, `${outer}/`),
      get(f, 'https://example.com/'),
    ]);
    const locked = foreign.status === 401 || foreign.status === 403;
    if (
      own.status >= 200 &&
      own.status < 300 &&
      own.text &&
      (locked || (onlyPlayer && fs))
    ) {
      const found = { player: f, outer, html: own.text };
      return found;
    }
  }
  // Sin reproductor envuelto, pero con publicidad conocida (DSPORTS 2 opción
  // 2, sudamericaplay: etiqueta de llvpn y aclib, que se le desplegaban):
  // la página se carga desde su HTML limpio (modo "clean", ver más abajo)
  if (HAS_ADS.test(page.text)) {
    const found = { clean: true, html: page.text };
    return found;
  }
  lockedCache.set(url, null);
  return null;
}

// Antes de que cargue la página: sin ventanas emergentes de publicidad, y
// aclib (la que abría el anuncio gigante en TYC: popunders y ventanas
// flotantes) queda sin efecto: cualquier cosa que le pidan no hace nada.
const NO_POPUPS_JS = `
window.open = function () { return null; };
try {
    var buriNoop = new Proxy(function () {}, {
        get: function () { return buriNoop; },
        apply: function () { return buriNoop; },
    });
    Object.defineProperty(window, 'aclib', { get: function () { return buriNoop; }, set: function () {}, configurable: false });
} catch (e) {}
true;
`;

// Modo "main": quita del reproductor sus scripts de publicidad (aclib y los
// de carga diferida con data-cfasync="false", típicos de popunders) y que no
// arranque silenciado (JW Player de dembed.st: "start_muted":true).
// Solo se quitan los scripts que son únicamente publicidad: el que llama a
// aclib.runPop({...}) y nada más, su cargador y la etiqueta por zona de
// llvpn. Quitar cualquiera que nombrara aclib borraba reproductores que la
// mencionan dentro de su código (streamxhd). aclib igual queda anulada.
const AD_ONLY_SCRIPT =
  /^\s*(aclib\.\w+\(\s*\{[^{}]*\}\s*\);?\s*)+$|^\s*window\[['"][A-Za-z0-9]{10,}['"]\]\s*=\s*['"]|^[^\n]{0,400}dataset\.zone\s*=[^\n]{0,200}tag\.min\.js[^\n]{0,200}$/;
// Detectores de "iframe con sandbox" que mandan a /block.html
const SANDBOX_CHECK = /sandbox[\s\S]*block\.html|block\.html[\s\S]*sandbox/;
const HAS_ADS = /aclib|tag\.min\.js|data-cfasync=["']false["']/i;
const cleanPlayerHtml = html =>
  html
    .replace(/<script\b[^>]*>([\s\S]*?)<\/script>/gi, (all, code) =>
      AD_ONLY_SCRIPT.test(code) ||
      (code.length < 6000 && SANDBOX_CHECK.test(code))
        ? ''
        : all,
    )
    .replace(
      /<script\b[^>]*data-cfasync=["']false["'][^>]*>\s*<\/script>/gi,
      '',
    )
    .replace(/(["']start_muted["']\s*:\s*)true/g, '$1false');

// Modo "main": el reproductor cree estar dentro de la página original.
// self/parent pasan a ser un Proxy de window: distintos de window (así
// "self !== top") pero funcionando igual (hls.js usa self.location.href).
const embeddedJs = outer => `
(function () {
    window.__buriMode = 'main';
    var w = window;
    var fake = new Proxy(w, {
        get: function (t, k) {
            var v = Reflect.get(t, k);
            return typeof v === 'function' && !/^[A-Z]/.test(String(k)) ? v.bind(t) : v;
        },
    });
    try { Object.defineProperty(window, 'self', { get: function () { return fake; }, configurable: true }); } catch (e) {}
    try { Object.defineProperty(window, 'parent', { get: function () { return fake; }, configurable: true }); } catch (e) {}
    try { Object.defineProperty(window, 'frameElement', { get: function () { return document.createElement('iframe'); }, configurable: true }); } catch (e) {}
    try { Object.defineProperty(Document.prototype, 'referrer', { get: function () { return ${JSON.stringify(
      `${outer}/`,
    )}; }, configurable: true }); } catch (e) {}
})();
${NO_POPUPS_JS}`;

// En Android, injectedJavaScriptBeforeContentLoaded se ejecuta recién al
// empezar a cargar (evaluateJavascript en onPageStarted): llega tarde, y el
// reproductor ya había mostrado "This player only works when embedded".
// En los modos "main" y "wrap" el HTML lo arma la app, así que esos scripts
// van como el primero de la página: corren antes que cualquier otro.
const withFirstScript = (html, js) => {
  const tag = `<script>${js.replace(/<\/script/gi, '<\\/script')}</script>`;
  return /<head[^>]*>/i.test(html)
    ? html.replace(/<head[^>]*>/i, h => h + tag)
    : tag + html;
};

const wrapHtml = player => `<!DOCTYPE html><html><head>
<script>window.__buriMode = 'wrap';${NO_POPUPS_JS}</script>
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="origin">
</head><body style="margin:0;background:#000;overflow:hidden">
<iframe src="${player.replace(
  /"/g,
  '&quot;',
)}" allow="autoplay; fullscreen; encrypted-media" allowfullscreen
 style="position:fixed;top:0;left:0;width:100%;height:100%;border:0"></iframe>
</body></html>`;

export default function WebPlayerView({ url, muted, onLoaded, onError }) {
  const webRef = useRef(null);
  const boxRef = useRef(null);
  // null = revisando; { mode: 'normal' | 'main' | 'wrap', … }
  const [plan, setPlan] = useState(null);
  const [pageUrl, setPageUrl] = useState(url);
  // Dominios a los que la página principal puede ir (el resto es publicidad)
  const allowed = useRef(new Set());
  const loadedOnce = useRef(false);

  useEffect(() => {
    let cancelled = false;
    setPlan(null);
    setPageUrl(url);
    loadedOnce.current = false;
    allowed.current = new Set([hostOf(url)]);
    findLockedPlayer(url).then(found => {
      if (cancelled) return;
      if (!found) return setPlan({ mode: 'normal' });
      if (found.clean) {
        // Su propia dirección como base: la página ve su dominio (sudamericaplay
        // lo comprueba) y el bloqueo de publicidad corre antes que todo
        return setPlan({
          mode: 'clean',
          html: withFirstScript(cleanPlayerHtml(found.html), NO_POPUPS_JS),
        });
      }
      allowed.current.add(hostOf(found.player));
      setPlan({
        mode: 'main',
        ...found,
        html: withFirstScript(
          cleanPlayerHtml(found.html),
          embeddedJs(found.outer),
        ),
      });
    });
    return () => {
      cancelled = true;
    };
  }, [url]);

  const onMessage = useCallback(
    e => {
      const data = String(e?.nativeEvent?.data || '');
      if (data === 'buri:fallback') {
        loadedOnce.current = false;
        setPlan(p => (p && p.mode === 'main' ? { ...p, mode: 'wrap' } : p));
      } else if (data.startsWith('buri:jump:')) {
        const target = data.slice('buri:jump:'.length);
        if (!/^https?:\/\//i.test(target)) return;
        allowed.current.add(hostOf(target));
        loadedOnce.current = false;
        setPageUrl(target);
      } else if (data.startsWith('buri:embedonly:')) {
        const player = data.slice('buri:embedonly:'.length);
        const outer = originOf(url);
        if (!/^https?:\/\//i.test(player) || !outer) return;
        get(player, `${outer}/`).then(r => {
          if (!r.text) return;
          const found = { player, outer, html: r.text };
          lockedCache.delete(url);
          loadedOnce.current = false;
          setPlan({
            mode: 'main',
            ...found,
            html: withFirstScript(cleanPlayerHtml(r.text), embeddedJs(outer)),
          });
        });
      }
    },
    [url],
  );

  // Bloquea que la publicidad se lleve la página principal a otro dominio
  // (popunders, redirecciones al tocar). Hasta que termina la primera carga
  // se permite todo, por si la dirección de la lista redirige.
  const onShouldStart = useCallback(req => {
    const u = req?.url || '';
    if (!/^https?:/i.test(u)) return !/^intent:|^market:/i.test(u);
    if (req.isTopFrame === false) return true;
    if (!loadedOnce.current) return true;
    return allowed.current.has(hostOf(u));
  }, []);

  // TV: el WebView no debe quedarse con el foco del control remoto (si no,
  // no se llega a los botones del reproductor ni a pantalla completa)
  useEffect(() => {
    if (!isTV) return;
    const tag = findNodeHandle(boxRef.current);
    if (tag != null) BuriPip?.blockFocus?.(tag);
  }, []);

  const injectMute = useCallback(m => {
    webRef.current?.injectJavaScript(`
            window.__buriMuted = ${m};
            document.querySelectorAll('video').forEach(function (v) {
                v.muted = ${m};
            });
            true;
        `);
  }, []);

  useEffect(() => {
    injectMute(muted);
  }, [muted, injectMute]);

  if (!plan)
    return <View ref={boxRef} style={styles.player} collapsable={false} />;

  const source =
    plan.mode === 'main'
      ? { html: plan.html, baseUrl: plan.player }
      : plan.mode === 'wrap'
      ? { html: wrapHtml(plan.player), baseUrl: `${plan.outer}/` }
      : plan.mode === 'clean' && pageUrl === url
      ? { html: plan.html, baseUrl: url }
      : { uri: pageUrl };

  return (
    <View ref={boxRef} style={styles.player} collapsable={false}>
      <WebView
        key={plan.mode}
        ref={webRef}
        style={styles.player}
        containerStyle={styles.player}
        source={source}
        // Mismo navegador con el que se pidió el reproductor
        userAgent={
          plan.mode === 'normal' ? undefined : BROWSER_HEADERS['User-Agent']
        }
        javaScriptEnabled
        domStorageEnabled
        allowsFullscreenVideo
        mediaPlaybackRequiresUserAction={false}
        // ("main" y "wrap" ya lo traen en su HTML; ver withFirstScript)
        injectedJavaScriptBeforeContentLoaded={
          plan.mode === 'normal' ? NO_POPUPS_JS : undefined
        }
        injectedJavaScript={AUTOPLAY_JS}
        onMessage={onMessage}
        onShouldStartLoadWithRequest={onShouldStart}
        // Reaplica el estado de mute en cada página (incluye el salto al iframe)
        onLoadEnd={() => {
          loadedOnce.current = true;
          injectMute(muted);
          onLoaded?.();
        }}
        // Evita que los popups de publicidad abran ventanas nuevas
        setSupportMultipleWindows={false}
        onError={onError}
        onHttpError={e => {
          if (e?.nativeEvent?.statusCode >= 400) onError?.(e);
        }}
      />
    </View>
  );
}
