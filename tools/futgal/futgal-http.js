'use strict';
/**
 * futgal-http.js
 * Cliente HTTP ligero con sesión JSESSIONID persistente (keep-alive),
 * decodificación ISO-8859-15 / UTF-8, entidades HTML y desofuscador
 * dinámico de marcadores Novanet (ntype / CSS / honeypots / 2 dígitos).
 * Cero dependencias externas (100% Node.js nativo).
 */

const https = require('node:https');
const http = require('node:http');

const SESSION_SEED_URL =
  'https://www.futgal.es/pnfg/NPcd/NFG_CmpJornada?cod_primaria=1000120';

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// Tabla por defecto de Novanet (respaldo si la página no incluye el script empaquetado)
const DEFAULT_NOVANET_D = [
  2, 5, 9, 4, 1, 0, 8, 6, 3, 7,
  1, 3, 5, 7, 9, 0, 2, 4, 6, 8,
  0, 2, 4, 6, 8, 1, 3, 5, 7, 9,
  7, 5, 2, 0, 9, 6, 3, 8, 4, 1
];

const HTML_ENTITIES = {
  nbsp: ' ',
  amp: '&',
  quot: '"',
  apos: "'",
  lt: '<',
  gt: '>',
  ordm: 'º',
  ordf: 'ª',
  deg: '°',
  ndash: '–',
  mdash: '—',
  middot: '·',
  Aacute: 'Á', aacute: 'á',
  Eacute: 'É', eacute: 'é',
  Iacute: 'Í', iacute: 'í',
  Oacute: 'Ó', oacute: 'ó',
  Uacute: 'Ú', uacute: 'ú',
  Uuml: 'Ü', uuml: 'ü',
  Ntilde: 'Ñ', ntilde: 'ñ',
  Ccedil: 'Ç', ccedil: 'ç',
  Agrave: 'À', agrave: 'à',
  Egrave: 'È', egrave: 'è',
  Ograve: 'Ò', ograve: 'ò'
};

function decodeHtmlEntities(str) {
  if (!str) return '';
  return String(str)
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number(dec);
      return Number.isFinite(code) ? String.fromCodePoint(code) : _;
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : _;
    })
    .replace(/&([a-zA-Z]+);/g, (full, name) =>
      Object.prototype.hasOwnProperty.call(HTML_ENTITIES, name)
        ? HTML_ENTITIES[name]
        : full
    );
}

function cleanText(str) {
  return decodeHtmlEntities(String(str || ''))
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function decodeBuffer(buffer, contentType) {
  const ct = String(contentType || '').toLowerCase();
  if (ct.includes('utf-8') || ct.includes('utf8')) {
    return buffer.toString('utf8');
  }
  try {
    return new TextDecoder('iso-8859-15').decode(buffer);
  } catch {
    return buffer.toString('latin1');
  }
}

/**
 * Desempaquetador puro (sin eval) del formato p,a,c,k,e,d usado por Novanet,
 * para extraer dinámicamente el vector `d=[...]` aunque FUTGAL lo cambie.
 */
function unpackPackerPayload(p, a, c, keywords) {
  const baseEncode = (num) => {
    const prefix = num < a ? '' : baseEncode(Math.floor(num / a));
    const rem = num % a;
    const ch = rem > 35 ? String.fromCharCode(rem + 29) : rem.toString(36);
    return prefix + ch;
  };
  const dict = Object.create(null);
  let count = c;
  while (count--) {
    const key = baseEncode(count);
    dict[key] = keywords[count] || key;
  }
  return p.replace(/\b\w+\b/g, (word) =>
    Object.prototype.hasOwnProperty.call(dict, word) ? dict[word] : word
  );
}

function extractNovanetArray(html) {
  if (!html) return DEFAULT_NOVANET_D;

  // 1. Buscar script empaquetado eval(function(p,a,c,k,e,d){...}("...",a,c,"...".split('|'),0,{}))
  const packedRe =
    /\}\(\s*(["'])([\s\S]*?)\1\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*(["'])([\s\S]*?)\5\.split\(["']\|["']\)/g;
  let m;
  while ((m = packedRe.exec(html)) !== null) {
    try {
      const payload = m[2].replace(/\\(["'\\])/g, '$1');
      const radix = Number(m[3]);
      const count = Number(m[4]);
      const words = m[6].split('|');
      const unpacked = unpackPackerPayload(payload, radix, count, words);
      const arrMatch = unpacked.match(/\bd\s*=\s*\[([\d,\s]+)\]/);
      if (arrMatch) {
        const nums = arrMatch[1]
          .split(',')
          .map((x) => Number(x.trim()))
          .filter(Number.isFinite);
        if (nums.length >= 10) return nums;
      }
    } catch {
      // Continuar con respaldo
    }
  }

  // 2. Buscar declaración directa var d = [2,5,9,...]
  const direct = html.match(
    /function\s+ntype[\s\S]{0,160}?\bd\s*=\s*\[([\d,\s]+)\]/i
  );
  if (direct) {
    const nums = direct[1]
      .split(',')
      .map((x) => Number(x.trim()))
      .filter(Number.isFinite);
    if (nums.length >= 10) return nums;
  }

  return DEFAULT_NOVANET_D;
}

/**
 * Elimina cualquier elemento HTML oculto con `display: none` (señuelos honeypot de Novanet)
 * respetando etiquetas anidadas del mismo tipo.
 */
function stripHiddenElements(html) {
  if (!html) return '';
  let out = String(html);
  // Pasadas iterativas de adentro hacia afuera para eliminar <span style="...display:none...">...</span>
  for (let pass = 0; pass < 4; pass++) {
    const next = out.replace(
      /<([a-z0-9]+)\b[^>]*style=["'][^"']*display\s*:\s*none[^"']*["'][^>]*>(?:(?!<\1\b)[\s\S])*?<\/\1>/gi,
      ''
    );
    if (next === out) break;
    out = next;
  }
  return out;
}

/**
 * Extrae el contenido interno de todos los `<span class="...resultado...">`
 * balanceando etiquetas `<span>...</span>` anidadas como un parser DOM real.
 */
function extractResultadoSpans(tableHtml) {
  const cleanTable = stripHiddenElements(tableHtml);
  const results = [];
  const openRe = /<span\b[^>]*class=["'][^"']*resultado[^"']*["'][^>]*>/gi;
  const tagRe = /<\/?span\b[^>]*>/gi;

  let m;
  while ((m = openRe.exec(cleanTable)) !== null) {
    const contentStart = m.index + m[0].length;
    tagRe.lastIndex = contentStart;
    let depth = 1;
    let endIdx = -1;
    let tm;

    while ((tm = tagRe.exec(cleanTable)) !== null) {
      if (tm[0].startsWith('</')) {
        depth--;
        if (depth === 0) {
          endIdx = tm.index;
          break;
        }
      } else if (!tm[0].endsWith('/>')) {
        depth++;
      }
    }

    if (endIdx >= contentStart) {
      results.push(cleanTable.slice(contentStart, endIdx));
      openRe.lastIndex = tagRe.lastIndex;
    }
  }

  return results;
}

/**
 * Decodifica un `<span class="...resultado...">` de Novanet soportando:
 * - Llamadas JS `ntype("idh...", n, i, "fa-...")`
 * - Reglas CSS `#idh...:before / :after { content: "..." }`
 * - Señuelos honeypot `<span style="display:none">...</span>`
 * - Marcadores de 1 o múltiples dígitos (0–9, 10+)
 */
function decodeScoreSpan(spanHtml, tableHtml, dArray = DEFAULT_NOVANET_D) {
  if (!spanHtml) return null;
  const cleanSpan = stripHiddenElements(spanHtml);
  const cleanTable = stripHiddenElements(tableHtml || '');
  const context = cleanTable + '\n' + cleanSpan;

  const resolveElemDigit = (elemId, innerHtml) => {
    const ntypeRe = new RegExp(
      `ntype\\(\\s*["']${elemId}["']\\s*,\\s*(\\d+)\\s*,\\s*(\\d+)`,
      'i'
    );
    const nm = context.match(ntypeRe);
    if (nm) {
      const n = parseInt(nm[1], 10);
      const i = parseInt(nm[2], 10);
      const idx = i * 10 + n;
      if (idx >= 0 && idx < dArray.length) return String(dArray[idx]);
    }

    const cssRe = new RegExp(`#${elemId}[^{]*\\{([^}]*)\\}`, 'gi');
    let cm;
    while ((cm = cssRe.exec(context)) !== null) {
      const rules = cm[1];
      if (/display\s*:\s*none/i.test(rules)) continue;
      const contentMatch = rules.match(
        /content\s*:\s*["'](?:\\0*3)?(\d)["']/i
      );
      if (contentMatch) return contentMatch[1];
    }

    return String(innerHtml || '')
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/<style[\s\S]*?<\/style>/gi, '')
      .replace(/<[^>]+>/g, '')
      .replace(/\D+/g, '');
  };

  // 1. Quitar scripts empaquetados (eval packer)
  let work = cleanSpan.replace(
    /<script[^>]*>[\s\S]*?eval\([\s\S]*?<\/script>/gi,
    ''
  );

  // 2. Sustituir cada etiqueta interna con id="idh..." (de adentro hacia afuera)
  for (let pass = 0; pass < 3; pass++) {
    const next = work.replace(
      /<([a-z0-9]+)\b[^>]*\bid=["']?(idh[a-zA-Z0-9_-]+)["']?[^>]*>((?:(?!<\1\b)[\s\S])*?)<\/\1>/gi,
      (_, _tag, elemId, inner) => resolveElemDigit(elemId, inner)
    );
    if (next === work) break;
    work = next;
  }

  // 3. Si quedase algún ntype("idh...", n, i) suelto
  work = work.replace(
    /<script[^>]*>\s*ntype\(\s*["']([a-zA-Z0-9_-]+)["']\s*,\s*(\d+)\s*,\s*(\d+)[^)]*\)\s*;?\s*<\/script>/gi,
    (_, _id, nStr, iStr) => {
      const idx = parseInt(iStr, 10) * 10 + parseInt(nStr, 10);
      return idx >= 0 && idx < dArray.length ? String(dArray[idx]) : '';
    }
  );

  // 4. Limpiar scripts/estilos/etiquetas restantes y extraer dígitos en orden
  const plain = decodeHtmlEntities(
    work
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/<style[\s\S]*?<\/style>/gi, '')
      .replace(/<[^>]+>/g, '')
  );

  const digits = plain.replace(/\D+/g, '');
  if (!digits.length) return null;
  const val = parseInt(digits, 10);
  return Number.isInteger(val) && val >= 0 && val <= 99 ? val : null;
}

class FutgalHttpClient {
  constructor(options = {}) {
    this.timeoutMs = options.timeoutMs || 8500;
    this.maxRetries = options.maxRetries || 3;
    this.cookies = new Map();
    this.httpsAgent = new https.Agent({
      keepAlive: true,
      maxSockets: 6,
      timeout: 15000
    });
    this.httpAgent = new http.Agent({
      keepAlive: true,
      maxSockets: 6
    });
    this._sessionPromise = null;
  }

  _cookieHeader() {
    if (!this.cookies.size) return '';
    const parts = [];
    for (const [k, v] of this.cookies.entries()) {
      parts.push(`${k}=${v}`);
    }
    return parts.join('; ');
  }

  _storeCookies(setCookieHeader) {
    if (!setCookieHeader) return;
    const list = Array.isArray(setCookieHeader)
      ? setCookieHeader
      : [setCookieHeader];
    for (const raw of list) {
      const first = String(raw || '').split(';')[0].trim();
      const eq = first.indexOf('=');
      if (eq > 0) {
        const name = first.slice(0, eq).trim();
        const val = first.slice(eq + 1).trim();
        if (name) this.cookies.set(name, val);
      }
    }
  }

  _rawGet(url, redirectsLeft = 5) {
    return new Promise((resolve, reject) => {
      const parsed = new URL(url);
      const isHttps = parsed.protocol === 'https:';
      const transport = isHttps ? https : http;
      const headers = {
        'User-Agent': USER_AGENT,
        Accept:
          'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'es-ES,es;q=0.9',
        Connection: 'keep-alive'
      };
      const cookieStr = this._cookieHeader();
      if (cookieStr) headers.Cookie = cookieStr;

      const req = transport.get(
        parsed,
        {
          agent: isHttps ? this.httpsAgent : this.httpAgent,
          headers
        },
        (res) => {
          this._storeCookies(res.headers['set-cookie']);

          if (
            res.statusCode >= 300 &&
            res.statusCode < 400 &&
            res.headers.location
          ) {
            res.resume();
            if (redirectsLeft <= 0) {
              reject(new Error(`Demasiadas redirecciones en ${url}`));
              return;
            }
            const nextUrl = new URL(res.headers.location, parsed.origin).href;
            this._rawGet(nextUrl, redirectsLeft - 1).then(resolve, reject);
            return;
          }

          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () => {
            const buffer = Buffer.concat(chunks);
            const html = decodeBuffer(buffer, res.headers['content-type']);
            resolve({
              statusCode: res.statusCode || 0,
              html,
              byteLength: buffer.length
            });
          });
        }
      );

      req.on('error', reject);
      req.setTimeout(this.timeoutMs, () => {
        req.destroy(new Error(`Timeout (${this.timeoutMs}ms) en ${url}`));
      });
    });
  }

  async ensureSession(forceReset = false) {
    if (this._sessionPromise) {
      await this._sessionPromise;
      if (!forceReset && this.cookies.size > 0) return;
    }
    if (this.cookies.size > 0 && !forceReset) return;

    this._sessionPromise = (async () => {
      try {
        if (forceReset) this.cookies.clear();
        await this._rawGet(SESSION_SEED_URL);
        if (this.cookies.size === 0) {
          await this._rawGet('https://www.futgal.es/');
        }
      } finally {
        this._sessionPromise = null;
      }
    })();

    return this._sessionPromise;
  }

  async fetchHtml(url, validator = null) {
    let lastErr = null;

    for (let attempt = 1; attempt <= this.maxRetries; attempt++) {
      try {
        await this.ensureSession(false);
        let res = await this._rawGet(url);

        const cookieRejected =
          /No se ha aceptado el cookie/i.test(res.html) ||
          res.byteLength < 350;

        if (cookieRejected) {
          await this.ensureSession(true);
          res = await this._rawGet(url);
        }

        if (res.statusCode < 200 || res.statusCode >= 400) {
          throw new Error(`HTTP ${res.statusCode}`);
        }

        if (/No se ha aceptado el cookie/i.test(res.html)) {
          throw new Error('FUTGAL rechazó la cookie de sesión.');
        }

        if (typeof validator === 'function') {
          validator(res.html);
        }

        return res.html;
      } catch (err) {
        lastErr = err;
        if (attempt < this.maxRetries) {
          const delayMs = attempt * 600;
          await new Promise((r) => setTimeout(r, delayMs));
        }
      }
    }

    throw lastErr || new Error(`Fallo al descargar ${url}`);
  }

  close() {
    try {
      this.httpsAgent.destroy();
      this.httpAgent.destroy();
    } catch {}
  }
}

module.exports = {
  FutgalHttpClient,
  DEFAULT_NOVANET_D,
  decodeHtmlEntities,
  cleanText,
  stripHiddenElements,
  extractResultadoSpans,
  extractNovanetArray,
  decodeScoreSpan
};
