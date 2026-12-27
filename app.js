'use strict';

/* =====================================================================
 * Mi Bodega
 *   1. Constantes y utilidades
 *   2. Base de datos (IndexedDB)
 *   3. Estado y stock
 *   4. Detección de duplicados
 *   5. Fotos
 *   6. Lectura de etiquetas con IA (Gemini / Claude)
 *   7. Navegación y diálogos
 *   8. Lista, búsqueda y filtros
 *   9. Ficha
 *  10. Formulario
 *  11. Escaneo
 *  12. Ajustes
 *  13. Copia de seguridad
 *  14. Arranque
 * ===================================================================== */

/* ---------- 1. Constantes y utilidades ---------- */

const TYPES = ['Tinto', 'Blanco', 'Rosado', 'Espumoso', 'Generoso'];
const BACKUP_APP = 'mi-bodega';
const BACKUP_VERSION = 1;
const DAY = 86400000;

const PROVIDERS = {
  gemini: {
    help: 'Tiene un nivel gratuito, suficiente para uso personal. Crea la clave en <a href="https://aistudio.google.com/apikey" target="_blank" rel="noopener">Google AI Studio</a>.',
    models: [
      ['gemini-flash-latest', 'Gemini Flash (recomendado)'],
      ['gemini-flash-lite-latest', 'Gemini Flash-Lite (más ligero)']
    ]
  },
  claude: {
    help: 'De pago por uso. Con Haiku, cada etiqueta cuesta bastante menos de un céntimo. Crea la clave en <a href="https://platform.claude.com/settings/keys" target="_blank" rel="noopener">Claude Console</a>.',
    models: [
      ['claude-haiku-5-5', 'Claude Haiku 5.5 (económico)'],
      ['claude-sonnet-5-6', 'Claude Sonnet 5.6'],
      ['claude-opus-5-6', 'Claude Opus 5.6 (más preciso)']
    ]
  }
};

const $ = (id) => document.getElementById(id);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const icon = (name) => `<svg aria-hidden="true"><use href="#i-${name}"/></svg>`;
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const bottles = (n) => plural(n, 'botella', 'botellas');
const clean = (v, max = 300) => String(v ?? '').trim().slice(0, max);
const newId = () => crypto.randomUUID();

/** Minúsculas, sin tildes ni signos: "Viña Ardanza" -> "vina ardanza" */
const norm = (v) => String(v ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

const toInt = (v, min, max, fallback) => {
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};

/** Año válido o 0 (sin añada). */
const toVintage = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n >= 1800 && n <= new Date().getFullYear() + 1 ? n : 0;
};

const formatDate = (ts) => new Date(ts).toLocaleDateString('es-ES', { day: 'numeric', month: 'short', year: 'numeric' });

/* ---------- 2. Base de datos ---------- */

const db = {
  conn: null,

  open() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open('mi-bodega', 1);
      req.onupgradeneeded = () => {
        req.result.createObjectStore('wines', { keyPath: 'id' }); // datos + miniatura
        req.result.createObjectStore('photos');                   // id -> Blob
        req.result.createObjectStore('settings');                 // clave -> valor
      };
      req.onsuccess = () => {
        db.conn = req.result;
        db.conn.onversionchange = () => db.conn.close();
        resolve();
      };
      req.onerror = () => reject(req.error);
    });
  },

  /** Ejecuta fn dentro de una única transacción: o se guarda todo o no se guarda nada. */
  tx(stores, mode, fn) {
    return new Promise((resolve, reject) => {
      const tx = db.conn.transaction(stores, mode);
      const req = fn(tx);
      tx.oncomplete = () => resolve(req?.result);
      tx.onabort = () => reject(tx.error || new Error('Operación cancelada'));
    });
  },

  all: (store) => db.tx([store], 'readonly', (t) => t.objectStore(store).getAll()),
  get: (store, key) => db.tx([store], 'readonly', (t) => t.objectStore(store).get(key)),
  setting: (key, value) => db.tx(['settings'], 'readwrite', (t) => t.objectStore('settings').put(value, key))
};

/* ---------- 3. Estado y stock ---------- */

const wines = new Map();
const settings = {
  provider: 'gemini',
  keys: { gemini: '', claude: '' },
  model: { gemini: PROVIDERS.gemini.models[0][0], claude: PROVIDERS.claude.models[0][0] },
  models: {},      // listas de modelos leídas de cada API al comprobar la clave
  lastBackup: 0
};
const filters = { q: '', stock: 'in', type: '', fav: false, vintage: '', appellation: '', sort: 'recent' };

const saveSettings = () => db.setting('config', structuredClone(settings));

/** Única puerta de entrada de datos externos (IA, formulario, copias): devuelve siempre un vino válido. */
function normalizeWine(src) {
  const now = Date.now();
  return {
    id: typeof src.id === 'string' && src.id ? src.id : newId(),
    name: clean(src.name, 160),
    producer: clean(src.producer, 160),
    vintage: toVintage(src.vintage),
    type: TYPES.includes(src.type) ? src.type : 'Tinto',
    appellation: clean(src.appellation, 120),
    region: clean(src.region, 120),
    country: clean(src.country, 80),
    grapes: (Array.isArray(src.grapes) ? src.grapes : []).map((g) => clean(g, 60)).filter(Boolean).slice(0, 20),
    tasting: clean(src.tasting, 2000),
    pairing: clean(src.pairing, 2000),
    inferred: (Array.isArray(src.inferred) ? src.inferred : []).filter((f) => INFERABLE.includes(f)),
    notes: String(src.notes ?? '').slice(0, 10000),
    location: clean(src.location, 80),
    rating: toInt(src.rating, 0, 5, 0),
    fav: src.fav === true,
    qty: toInt(src.qty, 0, 9999, 0),
    moves: (Array.isArray(src.moves) ? src.moves : [])
      .map((m) => ({ at: Number(m?.at) || now, delta: toInt(m?.delta, -9999, 9999, 0) }))
      .filter((m) => m.delta).slice(-50),
    createdAt: Number(src.createdAt) || now,
    updatedAt: Number(src.updatedAt) || now,
    thumb: src.thumb instanceof Blob ? src.thumb : null
  };
}

/** photo: Blob para guardarla, undefined para no tocar la existente. */
async function saveWine(wine, photo) {
  wines.set(wine.id, wine);
  await db.tx(['wines', 'photos'], 'readwrite', (t) => {
    t.objectStore('wines').put(wine);
    if (photo) t.objectStore('photos').put(photo, wine.id);
  });
}

async function changeStock(id, delta) {
  const wine = wines.get(id);
  if (!wine) return 0;
  const applied = Math.min(9999, Math.max(0, wine.qty + delta)) - wine.qty;
  if (!applied) return 0;

  wine.qty += applied;
  wine.updatedAt = Date.now();
  // Los toques seguidos (menos de 2 minutos) cuentan como un solo movimiento.
  const last = wine.moves.at(-1);
  if (last && Date.now() - last.at < 120000) {
    last.delta += applied;
    last.at = Date.now();
    if (!last.delta) wine.moves.pop();
  } else {
    wine.moves.push({ at: Date.now(), delta: applied });
    wine.moves = wine.moves.slice(-50);
  }
  await saveWine(wine);
  return applied;
}

/* ---------- 4. Detección de duplicados ---------- */

const FILLER = new Set(('bodega bodegas vina vinas vinedo vinedos vino vinos vi cava celler cellers chateau domaine ' +
  'the de del la las el los y e i s a sa sl slu sat scl coop cooperativa hijos do doca doc aoc').split(' '));

/** Palabras que identifican al vino, estén escritas en el nombre o en la bodega. */
function identity(wine) {
  const all = `${norm(wine.name)} ${norm(wine.producer)}`.split(' ').filter(Boolean);
  const words = all.filter((w) => !FILLER.has(w));
  return new Set(words.length ? words : all);
}

/**
 * exact:   mismo nombre + bodega + añada (y tipo). Nunca se crea otro registro.
 * similar: muy parecido (p. ej. falta una palabra o la añada). Decide el usuario.
 */
function findDuplicate(candidate, ignore = []) {
  const a = identity(candidate);
  if (!a.size) return null;
  const vintage = toVintage(candidate.vintage); // en el formulario, "sin añada" es texto vacío
  let similar = null;

  for (const wine of wines.values()) {
    if (ignore.includes(wine.id)) continue;
    const b = identity(wine);
    if (!b.size) continue;
    const [small, big] = a.size <= b.size ? [a, b] : [b, a];
    if (![...small].every((w) => big.has(w))) continue;

    const sameWords = small.size === big.size;
    const sameVintage = wine.vintage === vintage;
    const sameType = wine.type === candidate.type;
    if (sameWords && sameVintage && sameType) return { wine, kind: 'exact' };

    const vintageUnknown = !wine.vintage || !vintage;
    const closeWords = sameWords || (small.size >= 2 && big.size - small.size <= 2);
    if (!similar && closeWords && (sameVintage || (sameWords && vintageUnknown))) similar = { wine, kind: 'similar' };
  }
  return similar;
}

/** El mismo vino, ya terminado, en otra añada (la más reciente). */
function drunkVintage(candidate) {
  const key = (w) => `${w.type} ${[...identity(w)].sort().join(' ')}`;
  const wanted = key(candidate);
  return [...wines.values()]
    .filter((w) => !w.qty && w.vintage && w.vintage !== toVintage(candidate.vintage) && key(w) === wanted)
    .sort((a, b) => b.vintage - a.vintage)[0];
}

/* ---------- 5. Fotos ---------- */

const thumbUrls = new Map(); // id -> { blob, url }

function thumbHtml(wine) {
  if (!wine.thumb) return `<span class="thumb">${icon('bottle')}</span>`;
  let entry = thumbUrls.get(wine.id);
  if (!entry || entry.blob !== wine.thumb) {
    if (entry) URL.revokeObjectURL(entry.url);
    entry = { blob: wine.thumb, url: URL.createObjectURL(wine.thumb) };
    thumbUrls.set(wine.id, entry);
  }
  return `<span class="thumb"><img src="${entry.url}" alt="" decoding="async"></span>`;
}

/** Pinta un Blob en un contenedor y libera la URL anterior. */
function showPhoto(container, blob, alt = 'Etiqueta del vino') {
  if (container.dataset.url) URL.revokeObjectURL(container.dataset.url);
  if (!blob) {
    delete container.dataset.url;
    container.innerHTML = icon('bottle');
    container.style.backgroundColor = '';
    return;
  }
  const url = URL.createObjectURL(blob);
  container.dataset.url = url;
  container.innerHTML = `<img src="${url}" alt="${esc(alt)}">`;
}

/** La foto se ve entera; el hueco del marco toma el color de su fondo (blanco en las de tienda). */
const sampler = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
sampler.canvas.width = sampler.canvas.height = 8;

function matchFrame(img) {
  sampler.clearRect(0, 0, 8, 8);
  sampler.drawImage(img, 0, 0, 8, 8);
  const corners = [[0, 0], [7, 0], [0, 7], [7, 7]].map(([x, y]) => sampler.getImageData(x, y, 1, 1).data);
  if (corners.some((c) => c[3] < 128)) return '#fff'; // fondo transparente
  const avg = [0, 1, 2].map((i) => Math.round(corners.reduce((sum, c) => sum + c[i], 0) / 4));
  const uniform = corners.every((c) => [0, 1, 2].every((i) => Math.abs(c[i] - avg[i]) < 24));
  return uniform ? `rgb(${avg.join(' ')})` : '';
}
document.addEventListener('load', (e) => {
  const frame = e.target.matches?.('.thumb img, .photo-frame img') && e.target.parentElement;
  if (frame) frame.style.backgroundColor = matchFrame(e.target);
}, true);

/** Reduce la foto de la cámara (hasta 200 MP) a tres tamaños ligeros. */
async function processPhoto(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    try {
      await img.decode();
    } catch {
      throw new Error('No se puede abrir esa imagen. Si es HEIF/HEIC, desactiva "Fotos de alta eficiencia" en la cámara o elige un JPG.');
    }
    const resize = (max, type, quality) => new Promise((resolve, reject) => {
      const scale = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
      const ctx = canvas.getContext('2d');
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('No se ha podido procesar la foto.'))), type, quality);
    });
    return {
      ai: await resize(1568, 'image/jpeg', 0.86),  // para leer la etiqueta; no se guarda
      photo: await resize(1100, 'image/webp', 0.8),
      thumb: await resize(300, 'image/webp', 0.78)
    };
  } finally {
    URL.revokeObjectURL(url);
  }
}

const blobToDataUrl = (blob) => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(reader.result);
  reader.onerror = () => reject(reader.error);
  reader.readAsDataURL(blob);
});

function dataUrlToBlob(value) {
  const match = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(value || '');
  if (!match) return null;
  try {
    return new Blob([Uint8Array.from(atob(match[2]), (c) => c.charCodeAt(0))], { type: match[1] });
  } catch {
    return null;
  }
}

/* ---------- 6. Lectura de etiquetas con IA ---------- */

const INFERABLE = ['bodega', 'tipo', 'denominacion_origen', 'region', 'pais', 'uvas', 'notas_cata', 'maridaje'];

const LABEL_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['es_etiqueta_de_vino', 'nombre', 'bodega', 'anada', 'denominacion_origen', 'region', 'pais', 'tipo', 'uvas', 'notas_cata', 'maridaje', 'inferidos'],
  properties: {
    es_etiqueta_de_vino: { type: 'boolean', description: 'false si en la imagen no hay una botella o etiqueta de vino legible' },
    nombre: { type: 'string', description: 'Nombre comercial del vino, con su categoría si figura (Crianza, Reserva, Brut...). Sin la añada.' },
    bodega: { type: 'string', description: 'Bodega o productor' },
    anada: { type: 'integer', description: 'Año de cosecha impreso en la etiqueta; 0 si no se ve' },
    denominacion_origen: { type: 'string', description: 'Denominación de origen sin siglas, p. ej. "Ribera del Duero"' },
    region: { type: 'string', description: 'Región vinícola o comunidad autónoma' },
    pais: { type: 'string', description: 'País, en español' },
    tipo: { type: 'string', enum: TYPES },
    uvas: { type: 'array', items: { type: 'string' }, description: 'Variedades de uva' },
    notas_cata: { type: 'string', description: 'Notas de cata, máximo 2 frases' },
    maridaje: { type: 'string', description: 'Maridaje sugerido, máximo 2 frases' },
    inferidos: { type: 'array', items: { type: 'string', enum: INFERABLE }, description: 'Campos que NO figuran en la etiqueta y has completado con tu conocimiento' }
  }
};

const LABEL_PROMPT = `Eres un sumiller experto. Lee la etiqueta de vino de la imagen y extrae sus datos en español.

- Transcribe nombre, bodega y añada tal como aparecen, con sus tildes y con mayúsculas normales (no todo en mayúsculas).
- La añada es el año de cosecha. No la confundas con el año de fundación de la bodega ni con premios. Si no se ve, pon 0: no la deduzcas nunca.
- Si la denominación, la región, el país o las uvas no figuran en la etiqueta, complétalos solo cuando conozcas ese vino con seguridad; si no, deja una cadena vacía o una lista vacía.
- "Generoso" incluye jerez, manzanilla, oporto, madeira, vermut y vinos dulces fortificados. Cava y champán son "Espumoso".
- Si la etiqueta no trae notas de cata o maridaje, redáctalos tú de forma breve y concreta para ese estilo de vino.
- En "inferidos" enumera todos los campos que has completado sin leerlos en la etiqueta.
- Si la imagen no muestra un vino, pon es_etiqueta_de_vino en false y deja el resto vacío.`;

/** status: código HTTP (o motivo). retry: tiene sentido probar con otro modelo. */
class AiError extends Error {
  constructor(message, { status = '', retry = false } = {}) {
    super(status ? `${message} [${status}]` : message);
    this.status = status;
    this.retry = retry;
  }
}

const cleanKey = (key) => String(key || '').replace(/\s+/g, '');

async function apiFetch(url, options, signal, limit = 60000) {
  if (!navigator.onLine) throw new AiError('No hay conexión. Puedes rellenar los datos a mano y guardar la foto.');
  const timeout = AbortSignal.timeout(limit);
  let response;
  try {
    response = await fetch(url, { ...options, referrerPolicy: 'strict-origin-when-cross-origin', signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  } catch (error) {
    if (signal?.aborted) throw error;
    if (timeout.aborted) throw new AiError('El servicio ha tardado demasiado en responder. Inténtalo otra vez.', { status: 'tiempo agotado', retry: true });
    throw new AiError('No se ha podido conectar con el servicio de IA. Revisa la cobertura.', { status: 'sin respuesta' });
  }
  let body;
  try {
    body = await response.json();
  } catch (error) {
    if (signal?.aborted) throw error;
    body = null;
  }
  if (response.ok && body) return body;

  const detail = clean(body?.error?.message, 240);
  if (response.status === 401 || response.status === 403 || /api key/i.test(detail)) {
    throw new AiError(`La clave de API no es válida o no tiene permiso. Revísala en Ajustes. ${detail && `(${detail})`}`, { status: response.status });
  }
  if (/credit balance/i.test(detail)) throw new AiError('Tu cuenta de Claude Console no tiene saldo. Añade crédito para seguir.');
  const again = { status: response.status, retry: true };
  if (response.status === 404) throw new AiError('El modelo elegido ya no está disponible. Comprueba la clave en Ajustes para actualizar la lista y elige otro.', again);
  if (response.status === 429) throw new AiError('Has alcanzado el límite de uso del servicio. Espera un minuto o elige un modelo más ligero en Ajustes.', again);
  if (response.status >= 500) throw new AiError('El servicio de IA está saturado en este momento. Espera un par de minutos y reinténtalo.', again);
  throw new AiError(`El servicio de IA ha rechazado la petición${detail ? `: ${detail}` : '.'}`, { status: response.status });
}

const claudeHeaders = (key) => ({
  'content-type': 'application/json',
  'x-api-key': key,
  'anthropic-version': '2026-10-21',
  'anthropic-dangerous-direct-browser-access': 'true' // llamada directa desde el navegador, con tu propia clave
});

async function askClaude(key, model, image, signal) {
  const outputConfig = { format: { type: 'json_schema', schema: LABEL_SCHEMA } };
  if (/^claude-(haiku|sonnet|opus|fable)-5/.test(model)) outputConfig.effort = 'low';

  const body = await apiFetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: claudeHeaders(key),
    body: JSON.stringify({
      model,
      max_tokens: 8000,
      output_config: outputConfig,
      messages: [{
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: image } },
          { type: 'text', text: LABEL_PROMPT }
        ]
      }]
    })
  }, signal);

  if (body.stop_reason === 'refusal') throw new AiError('Claude ha rechazado analizar esta imagen. Prueba con otra foto o rellena los datos a mano.');
  if (body.stop_reason !== 'end_turn') throw new AiError('La respuesta ha llegado incompleta. Inténtalo otra vez.');
  return (body.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
}

const GEMINI_HEDGE = 12000; // ms sin respuesta antes de preguntar también a otro modelo

/** Una petición a un modelo concreto. simple: sin opciones avanzadas, por si el modelo no las admite. */
async function callGemini(key, model, image, signal, simple = false) {
  const prompt = simple
    ? `${LABEL_PROMPT}\n\nResponde solo con un objeto JSON que cumpla este esquema:\n${JSON.stringify(LABEL_SCHEMA)}`
    : LABEL_PROMPT;
  const body = await apiFetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ inlineData: { mimeType: 'image/jpeg', data: image } }, { text: prompt }] }],
      generationConfig: {
        responseMimeType: 'application/json',
        maxOutputTokens: 16384, // incluye lo que el modelo gasta en razonar
        ...(simple ? {} : { responseJsonSchema: LABEL_SCHEMA, thinkingConfig: { thinkingLevel: 'LOW' } })
      }
    })
  }, signal);

  const candidate = body.candidates?.[0];
  const reason = candidate?.finishReason || body.promptFeedback?.blockReason || '';
  const text = (candidate?.content?.parts || []).filter((p) => !p.thought).map((p) => p.text || '').join('');
  if (!candidate) throw new AiError('Gemini ha rechazado analizar esta imagen. Prueba con otra foto o rellena los datos a mano.', { status: reason });
  if ((reason && reason !== 'STOP') || !text) throw new AiError('La respuesta ha llegado incompleta. Inténtalo otra vez.', { status: reason || 'vacía', retry: true });
  return text;
}

/** Modelo elegido y, detrás, alternativas: Google satura a menudo un modelo mientras otros responden. */
function geminiModels(chosen) {
  const listed = (settings.models.gemini || []).map(([id]) => id)
    .filter((id) => /^gemini-[\d.]+-flash(-lite)?$/.test(id))
    .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
  const lite = listed.filter((id) => id.endsWith('-lite'));
  const flash = listed.filter((id) => !id.endsWith('-lite'));
  return [...new Set([chosen, 'gemini-flash-lite-latest', flash[1], lite[1], 'gemini-flash-latest'].filter(Boolean))].slice(0, 4);
}

async function callGeminiSafe(key, model, image, signal) {
  try {
    return await callGemini(key, model, image, signal);
  } catch (error) {
    if (error.status !== 400 || /clave/i.test(error.message)) throw error;
    return callGemini(key, model, image, signal, true);
  }
}

/**
 * Empieza por el modelo elegido. Si falla, o si pasan 12 s sin respuesta, pregunta además al
 * siguiente sin abandonar el anterior. Vale la primera respuesta que llegue; el resto se cancela.
 */
function askGemini(key, chosen, image, signal, onRetry) {
  const models = geminiModels(chosen);
  const race = new AbortController();
  const all = AbortSignal.any([signal, race.signal]);

  return new Promise((resolve, reject) => {
    let started = 0;
    let pending = 0;
    let firstError;
    let timer;

    const finish = (settle, value) => {
      clearTimeout(timer);
      settle(value);
      race.abort();
    };
    const launch = () => {
      clearTimeout(timer);
      if (started >= models.length) return;
      if (started) onRetry?.();
      const model = models[started++];
      pending++;
      if (started < models.length) timer = setTimeout(launch, GEMINI_HEDGE);
      callGeminiSafe(key, model, image, all).then(
        (text) => finish(resolve, text),
        (error) => {
          pending--;
          firstError ??= error;
          if (!(error instanceof AiError) || !error.retry) finish(reject, error);
          else if (started < models.length) launch();
          else if (!pending) finish(reject, firstError);
        }
      );
    };
    launch();
  });
}

/** Devuelve los datos de la etiqueta con los nombres de campo de la app. */
async function readLabel(imageBlob, signal, onRetry) {
  const key = cleanKey(settings.keys[settings.provider]);
  const model = settings.model[settings.provider];
  const image = (await blobToDataUrl(imageBlob)).split(',')[1];
  const text = await (settings.provider === 'claude' ? askClaude : askGemini)(key, model, image, signal, onRetry);

  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new AiError('No se ha entendido la respuesta de la IA. Inténtalo otra vez.');
  }
  if (!data || typeof data !== 'object') throw new AiError('No se ha entendido la respuesta de la IA. Inténtalo otra vez.');
  if (data.es_etiqueta_de_vino === false) throw new AiError('No se ve una etiqueta de vino legible. Acércate, evita reflejos y repite la foto.');

  return {
    name: data.nombre, producer: data.bodega, vintage: data.anada, type: data.tipo,
    appellation: data.denominacion_origen, region: data.region, country: data.pais,
    grapes: data.uvas, tasting: data.notas_cata, pairing: data.maridaje, inferred: data.inferidos
  };
}

/** Comprueba la clave pidiendo la lista de modelos (no consume tokens). */
async function fetchModels(provider, key) {
  if (provider === 'claude') {
    const body = await apiFetch('https://api.anthropic.com/v1/models?limit=100', { headers: claudeHeaders(key) });
    return (body.data || []).map((m) => [m.id, m.display_name || m.id]);
  }
  const body = await apiFetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000', { headers: { 'x-goog-api-key': key } });
  return (body.models || [])
    .filter((m) => m.supportedGenerationMethods?.includes('generateContent'))
    .map((m) => [m.name.replace('models/', ''), m.displayName || m.name])
    .filter(([id]) => /^gemini-.*(flash|pro)/.test(id) && !/image|tts|audio|live|embedding|robotics|computer|translate/.test(id));
}

/* ---------- 7. Navegación y diálogos ---------- */

let current = { v: 'home' };
let homeScroll = 0;

/** Cada pantalla es una entrada del historial: el gesto "atrás" de Android funciona como en una app nativa. */
function go(state, { replace = false } = {}) {
  history[replace ? 'replaceState' : 'pushState'](state, '');
  render(state);
}

function render(state) {
  leaveView();
  if (state.v === 'detail' && !wines.has(state.id)) state = { v: 'home' };
  if (state.v === 'form' && !draft) state = { v: 'home' };
  current = state;
  for (const v of ['home', 'detail', 'form', 'settings']) $(`v-${v}`).hidden = v !== state.v;
  ({ home: renderHome, detail: renderDetail, form: renderForm, settings: renderSettings })[state.v]();
  window.scrollTo(0, state.v === 'home' ? homeScroll : 0);
}

function leaveView() {
  if (current.v === 'home') homeScroll = window.scrollY;
  if (current.v === 'detail') flushDetail();
  if (current.v === 'form' && draft) {
    collectForm();
    if (!draft.done && draft.dirty) {
      toast('Has salido sin guardar.', 'Recuperar', () => go({ v: 'form' }));
    }
  }
}

window.addEventListener('popstate', (event) => {
  document.querySelectorAll('dialog[open]').forEach((d) => d.close());
  render(event.state || { v: 'home' });
});

document.addEventListener('click', (event) => {
  if (event.target.closest('[data-back]')) history.back();
  // Tocar fuera de una hoja la cierra (salvo mientras se analiza una foto).
  if (event.target.matches('dialog.sheet[open]') && event.target.id !== 'dlg-work') {
    const r = event.target.getBoundingClientRect();
    if (event.clientY < r.top) event.target.close();
  }
});

let toastTimer;
function toast(message, actionLabel, action) {
  const el = $('toast');
  clearTimeout(toastTimer);
  if (el.matches(':popover-open')) el.hidePopover();
  el.innerHTML = `<span>${esc(message)}</span>${actionLabel ? `<button type="button">${esc(actionLabel)}</button>` : ''}`;
  el.querySelector('button')?.addEventListener('click', () => { el.hidePopover(); action(); });
  el.showPopover();
  toastTimer = setTimeout(() => el.matches(':popover-open') && el.hidePopover(), actionLabel ? 7000 : 4000);
}

/** Pregunta con botones; devuelve el valor elegido o null si se cierra. */
function ask(title, text, options) {
  const dialog = $('dlg-ask');
  $('ask-title').textContent = title;
  $('ask-text').textContent = text;
  $('ask-actions').innerHTML = [...options, ['', 'Cancelar', 'btn-quiet']]
    .map(([value, label, cls = '']) => `<button type="button" class="btn btn-big ${cls}" value="${esc(value)}">${esc(label)}</button>`).join('');
  dialog.returnValue = '';
  return new Promise((resolve) => {
    $('ask-actions').onclick = (e) => {
      const button = e.target.closest('button');
      if (button) dialog.close(button.value);
    };
    dialog.addEventListener('close', () => resolve(dialog.returnValue || null), { once: true });
    dialog.showModal();
  });
}

function reportError(error) {
  console.error(error);
  toast(error?.name === 'QuotaExceededError'
    ? 'No queda espacio en el móvil para guardar. Libera espacio y repite.'
    : error?.message || 'Algo ha fallado. Inténtalo otra vez.');
}

/* ---------- 8. Lista, búsqueda y filtros ---------- */

const place = (w) => w.appellation || w.region;
const byText = (a, b) => a.localeCompare(b, 'es', { sensitivity: 'base' });

$('type-filter').innerHTML = `<button type="button" class="chip chip-fav" id="fav-filter">${icon('heart')}Favoritos</button>` + TYPES.map((t) => `<button type="button" class="chip" data-type="${t}">${t}</button>`).join('');

function fillSelect(select, allLabel, values, value) {
  select.innerHTML = `<option value="">${allLabel}</option>` + values.map(([v, label]) => `<option value="${esc(v)}">${esc(label)}</option>`).join('');
  select.value = value;
  select.classList.toggle('active', !!value);
}

function renderHome() {
  const all = [...wines.values()];
  const total = all.reduce((sum, w) => sum + w.qty, 0);
  const inStock = all.filter((w) => w.qty > 0).length;
  $('stats').textContent = all.length ? `${bottles(total)} de ${plural(inStock, 'vino', 'vinos')}` : 'Todavía sin botellas';
  $('tools').hidden = !all.length;
  $('backup-dot').hidden = !backupDue();

  // Opciones de los desplegables a partir de lo que hay guardado
  const years = [...new Set(all.map((w) => w.vintage))].sort((a, b) => b - a);
  const places = new Map();
  for (const w of all) if (place(w) && !places.has(norm(place(w)))) places.set(norm(place(w)), place(w));
  if (filters.vintage && !years.includes(Number(filters.vintage))) filters.vintage = '';
  if (filters.appellation && !places.has(filters.appellation)) filters.appellation = '';
  fillSelect($('f-vintage'), 'Añada', years.map((y) => [String(y), y ? String(y) : 'Sin añada']), filters.vintage);
  fillSelect($('f-do'), 'D.O.', [...places].sort((a, b) => byText(a[1], b[1])), filters.appellation);
  $('f-sort').value = filters.sort;

  $('stock-filter').querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', b.dataset.stock === filters.stock));
  $('type-filter').querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', b.dataset.type === filters.type));
  $('fav-filter').setAttribute('aria-pressed', filters.fav);

  renderList();
}

/** Fecha en que salió la última botella (0 si no consta). */
const finishedAt = (w) => (w.qty ? 0 : w.moves.findLast((m) => m.delta < 0)?.at || 0);

const historyBadge = (w) => (w.rating
  ? `<span class="count" aria-label="Terminado, ${plural(w.rating, 'estrella', 'estrellas')}"><span class="rate">${w.rating}★</span><small>bebido</small></span>`
  : '<span class="count zero">0<small>bebido</small></span>');

function matches(w, words, ignoreStock) {
  if (!ignoreStock && filters.stock === 'in' && w.qty === 0) return false;
  if (!ignoreStock && filters.stock === 'out' && w.qty > 0) return false;
  if (filters.fav && !w.fav) return false;
  if (filters.type && w.type !== filters.type) return false;
  if (filters.vintage !== '' && w.vintage !== Number(filters.vintage)) return false;
  if (filters.appellation && norm(place(w)) !== filters.appellation) return false;
  if (!words.length) return true;
  const text = norm([w.name, w.producer, w.vintage || '', w.type, w.appellation, w.region, w.country, w.grapes.join(' '), w.location, w.notes, w.tasting, w.pairing].join(' '));
  return words.every((word) => text.includes(word));
}

const SORTS = {
  recent: (a, b) => b.updatedAt - a.updatedAt,
  name: (a, b) => byText(a.name, b.name),
  vintage: (a, b) => (a.vintage || 9999) - (b.vintage || 9999) || byText(a.name, b.name),
  rating: (a, b) => b.rating - a.rating || byText(a.name, b.name)
};

function renderList() {
  const words = norm(filters.q).split(' ').filter(Boolean);
  const found = [...wines.values()].filter((w) => matches(w, words)).sort(SORTS[filters.sort]);

  $('list').innerHTML = found.map((w) => `
    <li><button type="button" class="row" data-id="${esc(w.id)}" data-type="${w.type}">
      ${thumbHtml(w)}
      <span>
        <span class="row-name">${esc(w.name)}${w.fav ? '<svg role="img" aria-label="Favorito"><use href="#i-heart"/></svg>' : ''}</span>
        ${w.producer ? `<span class="row-sub">${esc(w.producer)}</span>` : ''}
        <span class="row-sub"><span class="year">${w.vintage || w.type}</span>${place(w) ? `&ensp;${esc(place(w))}` : ''}</span>
      </span>
      ${w.qty ? `<span class="count">${w.qty}<small>bot.</small></span>` : historyBadge(w)}
    </button></li>`).join('');

  const empty = $('empty');
  empty.hidden = found.length > 0;
  if (found.length) return;
  if (!wines.size) {
    empty.innerHTML = '<h2>Aquí irá tu bodega</h2><p>Haz una foto a la etiqueta de la primera botella y la ficha se rellenará sola.</p>';
    return;
  }
  const hidden = [...wines.values()].filter((w) => matches(w, words, true)).length;
  if (filters.fav && [...wines.values()].every((w) => !w.fav)) {
    empty.innerHTML = '<h2>Aún no tienes favoritos</h2><p>Abre la ficha de un vino y toca el corazón de arriba a la derecha.</p>';
    return;
  }
  if (filters.stock === 'out' && [...wines.values()].every((w) => w.qty)) {
    empty.innerHTML = '<h2>Tu histórico está vacío</h2><p>Cuando termines la última botella de un vino, su ficha pasará aquí con tus notas y tu valoración.</p>';
    return;
  }
  empty.innerHTML = `<h2>Ningún vino coincide</h2>${hidden
    ? `<p>Hay ${plural(hidden, 'vino', 'vinos')} ${filters.stock === 'in' ? 'en el histórico' : 'en bodega'} que sí.</p><button type="button" class="btn" data-show="all">Mostrar todos</button>`
    : '<p>Prueba con otra búsqueda o quita los filtros.</p><button type="button" class="btn" data-show="reset">Quitar filtros</button>'}`;
}

$('q').addEventListener('input', (e) => { filters.q = e.target.value; renderList(); });
$('q').addEventListener('keydown', (e) => { if (e.key === 'Enter') e.target.blur(); });
$('stock-filter').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (b) { filters.stock = b.dataset.stock; renderHome(); }
});
$('type-filter').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.id === 'fav-filter') {
    filters.fav = !filters.fav;
    filters.stock = filters.fav ? 'all' : 'in'; // los favoritos incluyen los ya bebidos
  } else {
    filters.type = filters.type === b.dataset.type ? '' : b.dataset.type;
  }
  renderHome();
});
$('f-vintage').addEventListener('change', (e) => { filters.vintage = e.target.value; renderHome(); });
$('f-do').addEventListener('change', (e) => { filters.appellation = e.target.value; renderHome(); });
$('f-sort').addEventListener('change', (e) => { filters.sort = e.target.value; renderList(); });
$('empty').addEventListener('click', (e) => {
  const mode = e.target.closest('[data-show]')?.dataset.show;
  if (!mode) return;
  if (mode === 'reset') {
    Object.assign(filters, { q: '', type: '', fav: false, vintage: '', appellation: '' });
    $('q').value = '';
  } else {
    filters.stock = 'all';
  }
  renderHome();
});
$('list').addEventListener('click', (e) => {
  const row = e.target.closest('.row');
  if (row) go({ v: 'detail', id: row.dataset.id });
});

/* ---------- 9. Ficha ---------- */

const detailWine = () => wines.get(current.id);

function renderDetail() {
  const w = detailWine();
  const inferred = (...fields) => (fields.some((f) => w.inferred.includes(f)) ? ' <span class="ai-tag">(estimado por la IA)</span>' : '');
  $('v-detail').dataset.type = w.type;

  renderAgain();
  $('btn-fav').setAttribute('aria-pressed', !!w.fav);

  $('detail-head').innerHTML = `
    <div class="hero">
      <button type="button" class="photo-frame" id="d-photo" aria-label="Ampliar foto"></button>
      <div>
        ${w.vintage ? `<p class="hero-year">${w.vintage}</p>` : ''}
        <h1>${esc(w.name)}</h1>
        <p>${esc(w.producer)}</p>
      </div>
    </div>`;
  showPhoto($('d-photo'), w.thumb); // aparece al instante; después se carga la grande
  db.get('photos', w.id).then((photo) => {
    if (photo && current.id === w.id && $('d-photo')) showPhoto($('d-photo'), photo, `Etiqueta de ${w.name}`);
  }).catch(reportError);

  $('detail-nophoto').hidden = !!w.thumb;
  $('np-search').href = `https://www.google.com/search?udm=2&q=${encodeURIComponent([w.name, w.producer, w.vintage || '', 'etiqueta vino'].filter(Boolean).join(' '))}`;

  $('d-location').value = w.location;
  $('d-notes').value = w.notes;
  renderStars();
  renderLocations();

  const facts = [
    ['Tipo', esc(w.type) + inferred('tipo')],
    ['Añada', w.vintage || 'Sin añada'],
    ['D.O.', esc(w.appellation) + (w.appellation && inferred('denominacion_origen'))],
    ['Región', esc(w.region) + (w.region && inferred('region'))],
    ['País', esc(w.country) + (w.country && inferred('pais'))],
    ['Uvas', esc(w.grapes.join(', ')) + (w.grapes.length ? inferred('uvas') : '')]
  ].filter(([, v]) => v);

  $('detail-info').innerHTML = `
    <section class="block"><h2>El vino</h2>
      <dl class="facts">${facts.map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join('')}</dl></section>
    ${w.tasting ? `<section class="block"><h2>Notas de cata${inferred('notas_cata')}</h2><p class="prose">${esc(w.tasting)}</p></section>` : ''}
    ${w.pairing ? `<section class="block"><h2>Maridaje${inferred('maridaje')}</h2><p class="prose">${esc(w.pairing)}</p></section>` : ''}
    <section class="block"><h2>Movimientos</h2><ul class="moves" id="d-moves"></ul></section>`;
  renderStock();
}

async function setWinePhoto(id, file) {
  const { photo, thumb } = await processPhoto(file);
  const w = wines.get(id);
  if (!w) return;
  w.thumb = thumb;
  w.updatedAt = Date.now();
  await saveWine(w, photo);
  if (current.v === 'detail' && current.id === id) {
    showPhoto($('d-photo'), photo, `Etiqueta de ${w.name}`);
    $('detail-nophoto').hidden = true;
  }
  toast('Foto guardada.');
}

$('np-paste').addEventListener('click', async () => {
  const { id } = current;
  let blob;
  try {
    for (const item of await navigator.clipboard.read()) {
      const type = item.types.find((t) => t.startsWith('image/'));
      if (type) { blob = await item.getType(type); break; }
    }
  } catch (error) {
    console.warn('Portapapeles:', error);
    return toast('No se ha podido leer lo copiado. Permite el acceso al portapapeles, o guarda la imagen y usa Galería.');
  }
  if (!blob) return toast('No hay ninguna imagen copiada. Mantén pulsada la foto y elige «Copiar imagen».');
  setWinePhoto(id, blob).catch(reportError);
});

/** Aviso al reencontrar un vino del histórico: { id, draft } mientras sea reciente. */
let again = null;

function renderAgain() {
  const w = detailWine();
  const box = $('detail-again');
  box.hidden = again?.id !== w.id || w.qty > 0;
  if (box.hidden) return;
  const date = finishedAt(w);
  box.innerHTML = `<h2>Este vino ya lo has bebido${w.fav ? ' y es uno de tus favoritos' : ''}</h2>
    <p>${date ? `Terminaste la última botella el ${formatDate(date)}. ` : 'Está en tu histórico. '}${w.rating || w.notes ? 'Esto es lo que opinaste:' : 'No dejaste valoración ni notas.'}</p>
    ${w.rating ? `<p class="again-stars" role="img" aria-label="${plural(w.rating, 'estrella', 'estrellas')}">${'★'.repeat(w.rating)}${'☆'.repeat(5 - w.rating)}</p>` : ''}
    ${w.notes ? `<p class="again-notes">${esc(w.notes)}</p>` : ''}
    <p class="muted">Si lo has vuelto a comprar, pulsa + para devolverlo a la bodega.</p>
    <button type="button" class="link" id="again-other">No es este vino</button>`;
}

async function openAgain(wine, d, replace) {
  if (!wine.thumb && d.photo) { wine.thumb = d.thumb; await saveWine(wine, d.photo); }
  d.done = true;
  draft = null;
  again = { id: wine.id, draft: d };
  go({ v: 'detail', id: wine.id }, { replace });
}

$('detail-again').addEventListener('click', (e) => {
  if (e.target.id !== 'again-other') return;
  draft = Object.assign(again.draft, { done: false, dirty: true });
  again = null;
  go({ v: 'form' }, { replace: true });
});

function renderStock() {
  const w = detailWine();
  $('d-qty').innerHTML = `${w.qty}<small>${w.qty === 1 ? 'botella' : 'botellas'}</small>`;
  $('btn-minus').disabled = w.qty === 0;
  $('d-moves').innerHTML = w.moves.length
    ? w.moves.slice(-10).reverse().map((m) => `<li><span class="muted">${formatDate(m.at)}</span><span>${m.delta > 0 ? `+${m.delta}` : `−${-m.delta}`}</span></li>`).join('')
    : `<li class="muted">${w.qty ? `En tu bodega desde el ${formatDate(w.createdAt)}` : 'Sin movimientos: vino catado o bebido fuera de tu bodega.'}</li>`;
}

function renderStars() {
  const { rating } = detailWine();
  $('stars').innerHTML = [1, 2, 3, 4, 5].map((n) =>
    `<button type="button" class="star ${n <= rating ? 'on' : ''}" data-star="${n}" aria-pressed="${n === rating}" aria-label="${plural(n, 'estrella', 'estrellas')}">${icon('star')}</button>`).join('');
}

function renderLocations() {
  const list = (key) => [...new Set([...wines.values()].map((w) => w[key]).filter(Boolean))].sort(byText).map((v) => `<option value="${esc(v)}">`).join('');
  $('locations').innerHTML = list('location');
  $('appellations').innerHTML = list('appellation');
}

async function step(delta) {
  const id = current.id;
  const applied = changeStock(id, delta); // la memoria cambia al momento; el disco, justo después
  renderStock();
  renderAgain();
  navigator.vibrate?.(12);
  await applied;
  if (delta < 0 && wines.get(id)?.qty === 0) {
    toast('Última botella. Pasa a tu histórico.', 'Escribir notas', () => {
      if (current.id !== id) return;
      $('stars').scrollIntoView({ block: 'center' });
      $('d-notes').focus({ preventScroll: true });
    });
  }
}
$('btn-plus').addEventListener('click', () => step(1).catch(reportError));
$('btn-minus').addEventListener('click', () => step(-1).catch(reportError));

$('btn-fav').addEventListener('click', () => {
  const w = detailWine();
  w.fav = !w.fav;
  w.updatedAt = Date.now();
  $('btn-fav').setAttribute('aria-pressed', w.fav);
  navigator.vibrate?.(12);
  toast(w.fav ? 'Añadido a favoritos.' : 'Quitado de favoritos.');
  saveWine(w).catch(reportError);
});

$('stars').addEventListener('click', (e) => {
  const star = Number(e.target.closest('[data-star]')?.dataset.star);
  if (!star) return;
  const w = detailWine();
  w.rating = w.rating === star ? 0 : star; // tocar la misma estrella borra la nota
  w.updatedAt = Date.now();
  renderStars();
  saveWine(w).catch(reportError);
});

// Notas y ubicación se guardan solas mientras se escribe.
let detailTimer = null;
let detailPending = null;
function flushDetail() {
  clearTimeout(detailTimer);
  if (!detailPending) return;
  const w = detailPending;
  detailPending = null;
  if (wines.has(w.id)) saveWine(w).catch(reportError);
}
for (const [id, field] of [['d-notes', 'notes'], ['d-location', 'location']]) {
  $(id).addEventListener('input', (e) => {
    const w = detailWine();
    w[field] = e.target.value;
    w.updatedAt = Date.now();
    detailPending = w;
    clearTimeout(detailTimer);
    detailTimer = setTimeout(flushDetail, 500);
  });
}
document.addEventListener('visibilitychange', () => { if (document.hidden) flushDetail(); });

$('detail-head').addEventListener('click', (e) => {
  const img = e.target.closest('#d-photo')?.querySelector('img');
  if (!img) return;
  $('lightbox-img').src = img.src;
  $('dlg-photo').showModal();
});
$('dlg-photo').addEventListener('click', () => $('dlg-photo').close());

$('btn-edit').addEventListener('click', () => {
  flushDetail();
  draft = { ...structuredClone(detailWine()), editing: true };
  go({ v: 'form' });
});

$('btn-delete').addEventListener('click', async () => {
  const w = detailWine();
  const answer = await ask(`¿Eliminar ${w.name}?`, 'Se borrarán también su foto, tus notas y su historial. Si solo se ha terminado, déjalo en 0 botellas y quedará en el histórico.', [['yes', 'Eliminar', 'btn-primary']]);
  if (answer !== 'yes') return;
  try {
    await db.tx(['wines', 'photos'], 'readwrite', (t) => {
      t.objectStore('wines').delete(w.id);
      t.objectStore('photos').delete(w.id);
    });
    detailPending = null;
    wines.delete(w.id);
    history.back();
    toast('Vino eliminado.');
  } catch (error) { reportError(error); }
});

/* ---------- 10. Formulario ---------- */

/** Vino en edición o por guardar. Campos extra: editing, photo (Blob nueva), note, ignore, dirty, done. */
let draft = null;
const form = $('form');
const FORM_FIELDS = ['name', 'producer', 'vintage', 'country', 'appellation', 'region', 'grapes', 'tasting', 'pairing', 'location'];
const FIELD_TO_INFERRED = { producer: 'bodega', country: 'pais', appellation: 'denominacion_origen', region: 'region', grapes: 'uvas', tasting: 'notas_cata', pairing: 'maridaje' };

$('form-types').innerHTML = TYPES.map((t) => `<button type="button" class="chip" data-type="${t}">${t}</button>`).join('');

const startDraft = (data = {}) => ({ ...normalizeWine({ ...data, qty: 1 }), vintage: toVintage(data.vintage) || '', ignore: [], dirty: false });

function renderForm() {
  const d = draft;
  $('form-title').textContent = d.editing ? 'Editar datos' : 'Nuevo vino';
  $('form-save').textContent = d.editing ? 'Guardar cambios' : 'Guardar en mi bodega';
  $('form-note').hidden = !d.note;
  $('form-note').textContent = d.note || '';
  $('form-qty').hidden = $('form-location').hidden = !!d.editing;
  for (const f of FORM_FIELDS) form.elements[f].value = f === 'grapes' ? [].concat(d.grapes).join(', ') : d[f] || '';
  clearFormErrors();
  renderFormMarks();
  renderFormQty();
  renderLocations();
  showPhoto($('form-photo'), d.photo || d.thumb);
}

function renderFormMarks() {
  form.querySelectorAll('[data-inf]').forEach((el) => { el.textContent = draft.inferred.includes(el.dataset.inf) ? '· estimado, revísalo' : ''; });
  $('form-types').querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', b.dataset.type === draft.type));
  $('form-photo').dataset.type = draft.type;
}

function renderFormQty() {
  $('fq').textContent = draft.qty;
  $('fq-minus').disabled = draft.qty <= 0;
}

function collectForm() {
  for (const f of FORM_FIELDS) {
    if (f === 'location' && draft.editing) continue;
    const value = form.elements[f].value;
    draft[f] = f === 'grapes' ? value.split(',').map((g) => g.trim()).filter(Boolean) : value.trim();
  }
}

function clearFormErrors() {
  for (const f of ['name', 'vintage']) {
    form.elements[f].removeAttribute('aria-invalid');
    $(`${f}-error`).hidden = true;
  }
}

function fieldError(name) {
  form.elements[name].setAttribute('aria-invalid', 'true');
  $(`${name}-error`).hidden = false;
  form.elements[name].focus();
}

form.addEventListener('input', (e) => {
  draft.dirty = true;
  clearFormErrors();
  // Si corriges un dato estimado, deja de estar marcado como tal.
  const key = FIELD_TO_INFERRED[e.target.name];
  if (key && draft.inferred.includes(key)) {
    draft.inferred = draft.inferred.filter((f) => f !== key);
    renderFormMarks();
  }
});
$('form-types').addEventListener('click', (e) => {
  const type = e.target.closest('button')?.dataset.type;
  if (!type) return;
  draft.type = type;
  draft.dirty = true;
  draft.inferred = draft.inferred.filter((f) => f !== 'tipo');
  renderFormMarks();
});
$('fq-minus').addEventListener('click', () => { draft.qty = Math.max(0, draft.qty - 1); draft.dirty = true; renderFormQty(); });
$('fq-plus').addEventListener('click', () => { draft.qty = Math.min(9999, draft.qty + 1); draft.dirty = true; renderFormQty(); });

form.addEventListener('submit', (e) => { e.preventDefault(); submitForm().catch(reportError); });

let saving = false;
async function submitForm() {
  if (saving) return;
  collectForm();
  clearFormErrors();
  if (!draft.name) return fieldError('name');
  if (draft.vintage && !toVintage(draft.vintage)) return fieldError('vintage');

  const d = draft;
  const wine = normalizeWine(d);
  const dup = findDuplicate(wine, d.editing ? [wine.id] : d.ignore);
  if (d.editing) {
    // Al editar solo se impide acabar con dos registros idénticos.
    if (dup?.kind === 'exact') return toast('Ya hay otra ficha con ese nombre, bodega y añada.', 'Verla', () => { d.done = true; go({ v: 'detail', id: dup.wine.id }); });
  } else if (dup) {
    return showDuplicate(dup, d);
  }

  saving = true;
  try {
    if (d.editing) {
      const live = wines.get(wine.id); // conserva stock, notas, nota y ubicación actuales
      Object.assign(wine, { qty: live.qty, moves: live.moves, notes: live.notes, location: live.location, rating: live.rating, fav: live.fav });
    } else {
      wine.createdAt = Date.now();
      if (wine.qty) wine.moves = [{ at: Date.now(), delta: wine.qty }];
    }
    wine.updatedAt = Date.now();
    await saveWine(wine, d.photo);
    d.done = true;
    draft = null;
    if (d.editing) {
      history.back();
      toast('Cambios guardados.');
    } else {
      go({ v: 'detail', id: wine.id }, { replace: true });
      toast('Vino guardado en tu bodega.');
      navigator.storage?.persist?.(); // pide a Android que no borre los datos si falta espacio
    }
  } finally {
    saving = false;
  }
}

/** Aviso de vino repetido. El botón principal suma botellas con un solo toque. */
function showDuplicate({ wine, kind }, d) {
  const dialog = $('dlg-dup');
  const n = Math.max(1, d.qty);
  const others = [1, 2, 3, 6, 12].filter((x) => x !== n).slice(0, 4);
  const title = kind === 'exact' ? (wine.qty ? '¡Ya tienes este vino en tu bodega!' : 'Este vino ya lo has bebido')
    : (wine.qty ? 'Se parece a un vino que ya tienes' : 'Se parece a un vino que ya has bebido');
  const text = kind === 'exact'
    ? (wine.qty ? 'No hace falta crear otra ficha. ¿Cuántas botellas sumas?' : 'Está en tu histórico. ¿Cuántas botellas nuevas tienes?')
    : `¿Es el mismo que has añadido ahora (${[d.name, d.vintage].filter(Boolean).join(' ')})?`;

  $('dup-body').innerHTML = `
    <h2>${title}</h2><p class="muted">${esc(text)}</p>
    <div class="dup-wine" data-type="${wine.type}">
      ${thumbHtml(wine)}
      <span><span class="row-name">${esc(wine.name)}</span><span class="row-sub">${esc(wine.producer)}</span><span class="row-sub"><span class="year">${wine.vintage || wine.type}</span></span></span>
      <span class="count">${wine.qty}<small>bot.</small></span>
    </div>
    <button type="button" class="btn btn-primary btn-big" data-add="${n}">${kind === 'exact' ? '' : 'Es el mismo: '}+${bottles(n)}</button>
    <div class="quick">${others.map((x) => `<button type="button" class="btn" data-add="${x}" aria-label="Sumar ${bottles(x)}">+${x}</button>`).join('')}</div>
    ${wine.qty ? '' : '<button type="button" class="btn" data-act="history">Ver ficha y comentarios</button>'}
    <button type="button" class="btn btn-quiet" data-act="other">${kind === 'exact' ? 'No es este vino, revisar los datos' : 'Es otro vino, crear su ficha'}</button>`;

  $('dup-body').onclick = async (e) => {
    const button = e.target.closest('button');
    if (!button) return;
    dialog.close();
    if (button.dataset.act === 'history') return openAgain(wine, d, current.v === 'form').catch(reportError);
    if (button.dataset.act === 'other') {
      if (kind === 'similar') d.ignore.push(wine.id);
      if (current.v !== 'form') { draft = d; go({ v: 'form' }); }
      else if (kind === 'similar') submitForm().catch(reportError);
      return;
    }
    try {
      const added = await changeStock(wine.id, Number(button.dataset.add));
      if (!wine.thumb && d.photo) { wine.thumb = d.thumb; await saveWine(wine, d.photo); }
      d.done = true;
      draft = null;
      go({ v: 'detail', id: wine.id }, { replace: current.v === 'form' });
      navigator.vibrate?.(20);
      toast(`+${bottles(added)}. Ahora tienes ${wine.qty}.`, 'Deshacer', () => {
        changeStock(wine.id, -added).then(() => render(current)).catch(reportError);
      });
    } catch (error) { reportError(error); }
  };
  dialog.showModal();
}

/* ---------- 11. Escaneo ---------- */

const hasKey = () => !!cleanKey(settings.keys[settings.provider]);

function openScan() {
  $('scan-warning').hidden = hasKey();
  $('dlg-scan').showModal();
}
$('btn-scan').addEventListener('click', openScan);
$('scan-config').addEventListener('click', () => { $('dlg-scan').close(); go({ v: 'settings' }); });
$('scan-manual').addEventListener('click', () => { $('dlg-scan').close(); draft = startDraft(); go({ v: 'form' }); });

document.addEventListener('click', (e) => {
  const source = e.target.closest('[data-pick]')?.dataset.pick;
  if (source === 'camera') openCamera().catch(reportError);
  if (source === 'gallery') $('file-gallery').click();
});

function receivePhoto(file) {
  if (current.v === 'form') replaceDraftPhoto(file).catch(reportError);
  else if (current.v === 'detail') setWinePhoto(current.id, file).catch(reportError);
  else { $('dlg-scan').close(); scan(file).catch(reportError); }
}

/* Cámara integrada. Abrir la cámara de Samsung deja Chrome en segundo plano y Android puede
 * cerrarlo ("falta de memoria"), con lo que la foto se pierde. Aquí nunca se sale de la app. */
let camStream = null;

async function openCamera() {
  const dialog = $('dlg-camera');
  if (dialog.open) return;
  if (!navigator.mediaDevices?.getUserMedia) return $('file-camera').click();

  $('cam-shot').disabled = true;
  $('cam-torch').hidden = true;
  $('cam-hint').textContent = 'Abriendo la cámara…';
  dialog.showModal();
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 2560 }, height: { ideal: 1920 } }
    });
  } catch (error) {
    console.warn('Cámara no disponible:', error);
    if (dialog.open) {
      $('cam-hint').textContent = error.name === 'NotAllowedError'
        ? 'La app no tiene permiso para usar la cámara. Actívalo en Ajustes del móvil → Aplicaciones → Chrome → Permisos, o elige una foto de la galería.'
        : 'No se ha podido abrir la cámara. Cierra otras apps que la usen, o elige una foto de la galería.';
    }
    return;
  }
  if (!dialog.open) { // se canceló mientras se abría
    stream.getTracks().forEach((t) => t.stop());
    return;
  }
  camStream = stream;
  const video = $('cam-video');
  video.srcObject = stream;
  await video.play().catch(() => {});
  if (camStream !== stream) return;
  $('cam-hint').textContent = 'Encuadra la etiqueta de cerca y sin reflejos.';
  $('cam-shot').disabled = false;
  const torch = $('cam-torch');
  torch.hidden = !stream.getVideoTracks()[0].getCapabilities?.().torch;
  torch.setAttribute('aria-pressed', 'false');
}

$('dlg-camera').addEventListener('close', () => {
  camStream?.getTracks().forEach((t) => t.stop());
  camStream = null;
  $('cam-video').srcObject = null;
});
$('cam-cancel').addEventListener('click', () => $('dlg-camera').close());
document.addEventListener('visibilitychange', () => {
  if (document.hidden && camStream) $('dlg-camera').close(); // libera la cámara al salir de la app
});
$('cam-torch').addEventListener('click', async (e) => {
  const on = e.target.getAttribute('aria-pressed') !== 'true';
  try {
    await camStream.getVideoTracks()[0].applyConstraints({ advanced: [{ torch: on }] });
    e.target.setAttribute('aria-pressed', on);
  } catch (error) { console.warn('Sin linterna:', error); }
});
$('cam-shot').addEventListener('click', () => {
  const video = $('cam-video');
  if (!video.videoWidth) return;
  $('cam-shot').disabled = true;
  const canvas = document.createElement('canvas');
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  canvas.getContext('2d').drawImage(video, 0, 0);
  navigator.vibrate?.(20);
  canvas.toBlob((blob) => {
    $('dlg-camera').close();
    if (blob) receivePhoto(blob);
    else toast('No se ha podido hacer la foto. Inténtalo otra vez.');
  }, 'image/jpeg', 0.92);
});
for (const id of ['file-camera', 'file-gallery']) {
  $(id).addEventListener('change', (e) => {
    const [file] = e.target.files;
    e.target.value = ''; // permite volver a elegir la misma foto
    if (file) receivePhoto(file);
  });
}

async function replaceDraftPhoto(file) {
  const target = draft;
  const { photo, thumb } = await processPhoto(file);
  Object.assign(target, { photo, thumb, dirty: true });
  if (draft === target && current.v === 'form') showPhoto($('form-photo'), photo);
}

async function scan(file) {
  const dialog = $('dlg-work');
  const frame = $('work-photo');
  let controller = new AbortController();
  let finished = false;

  const busy = (title, text) => {
    $('work-title').textContent = title;
    $('work-text').textContent = text;
    frame.classList.add('busy');
    $('work-actions').innerHTML = '<button type="button" class="btn btn-quiet" data-work="cancel">Cancelar</button>';
  };

  showPhoto(frame, null);
  busy('Preparando la foto…', '');
  dialog.showModal();
  dialog.addEventListener('close', () => { finished = true; controller.abort(); }, { once: true });

  let images;
  try {
    images = await processPhoto(file);
  } catch (error) {
    dialog.close();
    throw error;
  }
  if (finished) return;
  showPhoto(frame, images.photo, 'Foto de la etiqueta');

  const toForm = (data, note) => {
    dialog.close();
    draft = Object.assign(startDraft(data), { photo: images.photo, thumb: images.thumb, note, dirty: true });
    go({ v: 'form' });
  };

  if (!hasKey()) return toForm({}, 'Sin clave de IA los datos se escriben a mano. Puedes configurarla en Ajustes.');

  const analyze = async () => {
    busy('Leyendo la etiqueta…', 'Suele tardar unos segundos.');
    controller = new AbortController();
    try {
      const data = await readLabel(images.ai, controller.signal, () => {
        if (!finished) $('work-text').textContent = 'Está tardando más de lo normal. Probando también con otro modelo…';
      });
      if (finished) return;
      const d = Object.assign(startDraft(data), { photo: images.photo, thumb: images.thumb, dirty: true });
      d.note = d.vintage
        ? 'Revisa los datos antes de guardar, sobre todo la añada.'
        : 'No se ha visto la añada en la etiqueta. Escríbela si la conoces.';
      const dup = findDuplicate(d);
      if (dup?.kind === 'exact' && !dup.wine.qty) {
        dialog.close();
        await openAgain(dup.wine, d);
      } else if (dup) {
        dialog.close();
        showDuplicate(dup, d);
      } else {
        const other = drunkVintage(d);
        if (other) d.note = `Ya bebiste la añada ${other.vintage}${other.rating ? ` y le diste ${plural(other.rating, 'estrella', 'estrellas')}` : ''}. ${d.note}`;
        dialog.close();
        draft = d;
        go({ v: 'form' });
      }
    } catch (error) {
      if (finished) return;
      if (!(error instanceof AiError)) console.error(error);
      frame.classList.remove('busy');
      $('work-title').textContent = 'No se ha podido leer';
      $('work-text').textContent = error instanceof AiError ? error.message : 'Ha ocurrido un error inesperado. Inténtalo otra vez.';
      $('work-actions').innerHTML = `
        <button type="button" class="btn btn-primary btn-big" data-work="retry">Reintentar</button>
        <button type="button" class="btn btn-big" data-work="photo">Hacer otra foto</button>
        <button type="button" class="btn btn-big" data-work="manual">Rellenar a mano</button>`;
    }
  };

  $('work-actions').onclick = (e) => {
    const action = e.target.closest('[data-work]')?.dataset.work;
    if (action === 'cancel') dialog.close();
    if (action === 'retry') analyze();
    if (action === 'manual') toForm({}, '');
    if (action === 'photo') { dialog.close(); openCamera().catch(reportError); }
  };
  await analyze();
}

/* ---------- 12. Ajustes ---------- */

function renderSettings() {
  const p = settings.provider;
  $('provider').querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', b.dataset.provider === p));
  $('provider-help').innerHTML = PROVIDERS[p].help;
  $('api-key').value = settings.keys[p];
  $('test-result').hidden = true;
  renderModels();
  renderBackupInfo();
  renderStorage();
}

function renderModels() {
  const p = settings.provider;
  const base = PROVIDERS[p].models;
  const extra = (settings.models[p] || []).filter(([id]) => !base.some(([b]) => b === id));
  const all = [...base, ...extra];
  if (!all.some(([id]) => id === settings.model[p])) all.push([settings.model[p], settings.model[p]]);
  $('model').innerHTML = all.map(([id, label]) => `<option value="${esc(id)}">${esc(label)}</option>`).join('');
  $('model').value = settings.model[p];
}

$('btn-settings').addEventListener('click', () => go({ v: 'settings' }));
$('provider').addEventListener('click', (e) => {
  const p = e.target.closest('button')?.dataset.provider;
  if (!p) return;
  settings.provider = p;
  saveSettings().catch(reportError);
  renderSettings();
});
$('api-key').addEventListener('input', (e) => {
  settings.keys[settings.provider] = cleanKey(e.target.value);
  saveSettings().catch(reportError);
});
$('show-key').addEventListener('change', (e) => { $('api-key').type = e.target.checked ? 'text' : 'password'; });
$('model').addEventListener('change', (e) => { settings.model[settings.provider] = e.target.value; saveSettings().catch(reportError); });

$('btn-test').addEventListener('click', async () => {
  const p = settings.provider;
  const key = cleanKey(settings.keys[p]);
  const result = $('test-result');
  result.hidden = false;
  if (!key) { result.textContent = 'Pega primero tu clave.'; return; }
  if (/[^\x21-\x7e]/.test(key)) { result.textContent = 'La clave contiene caracteres extraños. Cópiala de nuevo.'; return; }
  result.textContent = 'Comprobando…';
  $('btn-test').disabled = true;
  try {
    settings.models[p] = await fetchModels(p, key);
    await saveSettings();
    if (settings.provider === p) {
      renderModels();
      result.textContent = 'Clave válida y guardada. Ya puedes escanear etiquetas.';
    }
  } catch (error) {
    if (settings.provider === p) result.textContent = error.message;
  } finally {
    $('btn-test').disabled = false;
  }
});

async function renderStorage() {
  const parts = [`${plural(wines.size, 'vino guardado', 'vinos guardados')} en este móvil.`];
  try {
    const { usage } = await navigator.storage.estimate();
    parts.push(`Ocupan ${(usage / 1048576).toLocaleString('es-ES', { maximumFractionDigits: 1 })} MB.`);
    parts.push(await navigator.storage.persisted()
      ? 'Android no los borrará para liberar espacio.'
      : 'Instala la app para que Android no los borre si falta espacio.');
  } catch { /* dato informativo: si el navegador no lo da, se omite */ }
  $('storage-info').textContent = parts.join(' ');
}

/* ---------- 13. Copia de seguridad ---------- */

const backupDue = () => wines.size >= 3 && Date.now() - settings.lastBackup > 30 * DAY;

function renderBackupInfo() {
  $('backup-info').textContent = settings.lastBackup
    ? `Última copia: ${formatDate(settings.lastBackup)}.${backupDue() ? ' Conviene hacer una nueva.' : ''}`
    : 'Todavía no has hecho ninguna copia.';
}

async function exportBackup() {
  // Se compone por trozos para no crear una única cadena gigante con todas las fotos.
  const parts = [`{"app":"${BACKUP_APP}","version":${BACKUP_VERSION},"exportedAt":"${new Date().toISOString()}","wines":[`];
  let first = true;
  for (const wine of wines.values()) {
    const photo = await db.get('photos', wine.id);
    const record = {
      ...wine,
      thumb: wine.thumb ? await blobToDataUrl(wine.thumb) : null,
      photo: photo ? await blobToDataUrl(photo) : null
    };
    parts.push(new Blob([(first ? '\n' : ',\n') + JSON.stringify(record)]));
    first = false;
  }
  parts.push('\n]}');

  const url = URL.createObjectURL(new Blob(parts, { type: 'application/json' }));
  const link = document.createElement('a');
  const now = new Date();
  const stamp = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((n) => String(n).padStart(2, '0')).join('-');
  link.href = url;
  link.download = `mi-bodega-${stamp}.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 60000);

  settings.lastBackup = Date.now();
  await saveSettings();
  renderBackupInfo();
  toast(`Copia de ${plural(wines.size, 'vino', 'vinos')} guardada en Descargas.`);
}

async function importBackup(file) {
  let data;
  try {
    data = JSON.parse(await file.text());
  } catch {
    throw new Error('El archivo no es una copia válida: no se puede leer como JSON.');
  }
  if (data?.app !== BACKUP_APP || !Array.isArray(data.wines)) throw new Error('El archivo no es una copia de Mi Bodega.');
  if (data.version > BACKUP_VERSION) throw new Error('La copia es de una versión más nueva de la app. Actualízala antes de importar.');

  const incoming = data.wines.filter((w) => w && typeof w === 'object' && clean(w.name)).map((w) => ({
    wine: normalizeWine({ ...w, thumb: dataUrlToBlob(w.thumb) }),
    photo: dataUrlToBlob(w.photo)
  }));
  if (!incoming.length) throw new Error('La copia no contiene ningún vino.');

  let mode = 'merge';
  if (wines.size) {
    mode = await ask(`Copia con ${plural(incoming.length, 'vino', 'vinos')}`,
      `Ahora tienes ${wines.size}. Combinar añade los que faltan y, si un vino está en los dos sitios, deja la versión más reciente. Reemplazar borra lo que hay ahora.`,
      [['merge', 'Combinar', 'btn-primary'], ['replace', 'Reemplazar todo']]);
    if (!mode) return;
  }

  let accepted = incoming;
  const completed = new Map(); // vinos que ya tenías y reciben notas o valoración de la copia
  if (mode === 'merge') {
    accepted = incoming.filter(({ wine }) => {
      const local = wines.get(wine.id);
      if (local) return wine.updatedAt > local.updatedAt;
      const dup = findDuplicate(wine);
      if (dup?.kind !== 'exact') return true;
      const mine = completed.get(dup.wine.id) || dup.wine;
      const newNotes = wine.notes && !mine.notes.includes(wine.notes);
      const newRating = wine.rating && !mine.rating;
      if (newNotes || newRating) {
        completed.set(mine.id, {
          ...mine,
          notes: newNotes ? [mine.notes, wine.notes].filter(Boolean).join('\n\n') : mine.notes,
          rating: mine.rating || wine.rating,
          updatedAt: Date.now()
        });
      }
      return false;
    });
  }
  await db.tx(['wines', 'photos'], 'readwrite', (t) => {
    const wineStore = t.objectStore('wines');
    const photoStore = t.objectStore('photos');
    if (mode === 'replace') { wineStore.clear(); photoStore.clear(); }
    for (const { wine, photo } of accepted) {
      wineStore.put(wine);
      if (photo) photoStore.put(photo, wine.id);
    }
    for (const wine of completed.values()) wineStore.put(wine);
  });
  if (mode === 'replace') wines.clear();
  for (const { wine } of accepted) wines.set(wine.id, wine);
  for (const wine of completed.values()) wines.set(wine.id, wine);

  renderSettings();
  const skipped = incoming.length - accepted.length - completed.size;
  toast(`${plural(accepted.length, 'vino importado', 'vinos importados')}.${completed.size ? ` ${plural(completed.size, 'que ya tenías ha recibido', 'que ya tenías han recibido')} sus notas.` : ''}${skipped ? ` ${plural(skipped, 'ya estaba', 'ya estaban')} al día.` : ''}`);
}

$('btn-export').addEventListener('click', async (e) => {
  if (!wines.size) return toast('Todavía no hay vinos que exportar.');
  e.target.disabled = true;
  try { await exportBackup(); } catch (error) { reportError(error); } finally { e.target.disabled = false; }
});
$('btn-import').addEventListener('click', () => $('file-backup').click());
$('file-backup').addEventListener('change', (e) => {
  const [file] = e.target.files;
  e.target.value = '';
  if (file) importBackup(file).catch(reportError);
});

/* ---------- 14. Arranque ---------- */

let installPrompt = null;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installPrompt = e;
  $('install-banner').hidden = false;
});
window.addEventListener('appinstalled', () => { $('install-banner').hidden = true; });
$('btn-install').addEventListener('click', async () => {
  $('install-banner').hidden = true;
  await installPrompt?.prompt();
});

window.addEventListener('unhandledrejection', (e) => reportError(e.reason));

async function start() {
  try {
    await db.open();
    const [saved, stored] = await Promise.all([db.get('settings', 'config'), db.all('wines')]);
    if (saved) Object.assign(settings, saved);
    for (const wine of stored) wines.set(wine.id, wine);
  } catch (error) {
    console.error(error);
    $('stats').textContent = '';
    $('tools').hidden = $('btn-scan').hidden = true;
    $('empty').hidden = false;
    $('empty').innerHTML = '<h2>No se puede abrir la base de datos</h2><p>Sal del modo incógnito o libera espacio en el móvil y vuelve a abrir la app.</p>';
    return;
  }
  const scanNow = new URLSearchParams(location.search).get('accion') === 'escanear';
  history.replaceState({ v: 'home' }, '', location.pathname);
  render({ v: 'home' });
  if (scanNow) openScan();
}
start();

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch((error) => console.warn('Sin modo sin conexión:', error));
}
