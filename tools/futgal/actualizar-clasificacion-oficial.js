'use strict';
/**
 * actualizar-clasificacion-oficial.js
 * Descarga y valida la clasificación oficial de FUTGAL por HTTP directo
 * con sesión persistente (sin Playwright, < 0.4s).
 */

const fs = require('node:fs');
const {
  FutgalHttpClient,
  cleanText,
  extractNovanetArray,
  decodeScoreSpan
} = require('./futgal-http');

const CLASIF_URLS = (jornada) => [
  `https://www.futgal.es/pnfg/NPcd/NFG_VisClasificacion?cod_primaria=1000120&codjornada=${jornada}&codcompeticion=26991153&codgrupo=28251751&cod_agrupacion=1`,
  'https://www.futgal.es/pnfg/NPcd/NFG_VisClasificacion?cod_primaria=1000120&codcompeticion=26991153&codgrupo=28251751&cod_agrupacion=1',
  `https://www.futgal.es/pnfg/NPcd/NFG_VisClasificacion?cod_primaria=1000110&CodCompeticion=26991153&CodGrupo=28251751&CodTemporada=22&cod_agrupacion=1&Sch_Codigo_Delegacion=1&Sch_Tipo_Juego=1&CodJornada=${jornada}`
];

function clean(s) {
  return cleanText(s);
}

function norm(s) {
  return clean(s)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/\./g, '')
    .replace(/[^A-Z0-9Ñ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseNum(v) {
  const m = clean(v).replace(',', '.').match(/^-?\d+(?:\.\d+)?$/);
  if (m) return Number(m[0]);
  const loose = clean(v).replace(',', '.').match(/-?\d+(?:\.\d+)?/);
  return loose ? Number(loose[0]) : null;
}

function readJson(path, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(path, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(path, val) {
  fs.writeFileSync(path, JSON.stringify(val, null, 2) + '\n', 'utf8');
}

function equipos(comp) {
  const m = new Map();
  for (const j of comp.jornadas || []) {
    for (const p of j.partidos || []) {
      for (const x of [p.local, p.visitante]) {
        const k = norm(x);
        if (k && !/^ULTIMA ACTUALIZACION\b/.test(k) && !m.has(k)) {
          m.set(k, clean(x));
        }
      }
    }
  }
  return [...m.values()];
}

function calculados(comp) {
  const out = new Map();
  function e(name) {
    const k = norm(name);
    if (!out.has(k)) out.set(k, { pts: 0, pj: 0, g: 0, e: 0, p: 0, gf: 0, gc: 0 });
    return out.get(k);
  }

  for (const j of comp.jornadas || []) {
    for (const p of j.partidos || []) {
      if (!p.resultado) continue;
      const gl = Number(p.resultado.local);
      const gv = Number(p.resultado.visitante);
      if (!Number.isFinite(gl) || !Number.isFinite(gv)) continue;
      const a = e(p.local);
      const b = e(p.visitante);
      a.pj++;
      b.pj++;
      a.gf += gl;
      a.gc += gv;
      b.gf += gv;
      b.gc += gl;
      if (gl > gv) {
        a.g++;
        b.p++;
        a.pts += 3;
      } else if (gv > gl) {
        b.g++;
        a.p++;
        b.pts += 3;
      } else {
        a.e++;
        b.e++;
        a.pts++;
        b.pts++;
      }
    }
  }
  return out;
}

function extraerCeldaTexto(cellHtml, trHtml, dArray) {
  if (/ntype\(|idh\d+/i.test(cellHtml)) {
    const decoded = decodeScoreSpan(cellHtml, trHtml, dArray);
    if (decoded !== null) return String(decoded);
  }
  return clean(
    String(cellHtml || '')
      .replace(
        /<span[^>]*style=["'][^"']*display\s*:\s*none[^"']*["'][^>]*>[\s\S]*?<\/span>/gi,
        ''
      )
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/<style[\s\S]*?<\/style>/gi, '')
      .replace(/<[^>]+>/g, ' ')
  );
}

function extraerFilasHtml(html) {
  const dArray = extractNovanetArray(html);
  const trs = [...String(html || '').matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)];
  const rows = [];

  for (const m of trs) {
    const trBody = m[1];
    const cells = [
      ...trBody.matchAll(/<(?:td|th)\b[^>]*>([\s\S]*?)<\/(?:td|th)>/gi)
    ].map((c) => extraerCeldaTexto(c[1], trBody, dArray));

    if (cells.filter(Boolean).length >= 3) {
      rows.push(cells);
    }
  }

  return rows;
}

function matchEquipo(cells, eqs) {
  for (let i = 0; i < cells.length; i++) {
    const k = norm(cells[i]);
    if (!k) continue;
    for (const e of eqs) {
      if (k === norm(e)) return { equipo: e, indice: i };
    }
  }
  for (let i = 0; i < cells.length; i++) {
    const k = norm(cells[i]);
    if (!k) continue;
    for (const e of eqs) {
      const ek = norm(e);
      if ((k.includes(ek) || ek.includes(k)) && Math.min(k.length, ek.length) >= 6) {
        return { equipo: e, indice: i };
      }
    }
  }
  return null;
}

function detectarPts(rows, calc) {
  const max = Math.max(...rows.map((r) => r.cells.length));
  const totalJugados = [...calc.values()].reduce((acc, v) => acc + (v.pj || 0), 0);
  const cand = [];

  for (let col = 0; col < max; col++) {
    let valid = 0;
    let err = 0;
    let errN = 0;
    let isTeamCol = false;
    const vals = [];

    for (const r of rows) {
      if (r.hit.indice === col) {
        isTeamCol = true;
        break;
      }
      const v = parseNum(r.cells[col]);
      if (v === null || !Number.isInteger(v)) continue;

      valid++;
      vals.push(v);

      const cc = calc.get(norm(r.hit.equipo));
      const expectedPts = cc && Number.isFinite(Number(cc.pts)) ? Number(cc.pts) : 0;
      err += Math.abs(v - expectedPts);
      errN++;
    }

    if (isTeamCol || valid < 14 || errN < 14) continue;

    // Descartar la columna de posición 1..16
    const parecePosicion =
      vals.length === 16 && vals.every((v, i) => v === i + 1);
    if (parecePosicion) continue;

    const minVal = Math.min(...vals);
    const maxVal = Math.max(...vals);
    if (minVal < -20 || maxVal > 95) continue;

    // A mitad de liga los puntos superan claramente 0; en J1 permitimos desde 0
    if (totalJugados >= 32 && maxVal < 4) continue;

    // Verificar que la columna está ordenada de forma monótona descendente (propio de Pts en clasificación)
    let inversiones = 0;
    for (let i = 1; i < vals.length; i++) {
      if (vals[i] > vals[i - 1]) inversiones++;
    }
    if (inversiones > 2) continue;

    const avgErr = err / errN;
    cand.push({ col, avgErr, inversiones });
  }

  cand.sort(
    (a, b) =>
      a.avgErr - b.avgErr ||
      a.inversiones - b.inversiones ||
      Math.abs(a.col - 3) - Math.abs(b.col - 3)
  );

  if (!cand.length) {
    throw new Error('No se encontraron columnas candidatas de puntos en la clasificación.');
  }

  if (cand[0].avgErr > 6) {
    throw new Error(
      `Columna de puntos poco fiable (error medio ${cand[0].avgErr.toFixed(3)}).`
    );
  }

  console.log(
    'Columna de puntos detectada:',
    cand[0].col,
    'error medio:',
    cand[0].avgErr.toFixed(3)
  );

  return cand[0].col;
}

function clasificacionesIguales(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

async function actualizarClasificacionOficial(options = {}) {
  const compPath = options.compPath || 'competicion.json';
  const clasifPath = options.clasifPath || 'clasificacion-oficial.json';
  const ownClient = !options.client;
  const client = options.client || new FutgalHttpClient();

  try {
    const comp = options.comp || readJson(compPath);
    if (!comp) throw new Error(`No se pudo leer ${compPath}.`);

    const eqs = equipos(comp);
    if (eqs.length !== 16) {
      throw new Error(`Calendario: ${eqs.length}/16 equipos.`);
    }

    const calc = calculados(comp);

    const jornadasConResultados = (comp.jornadas || [])
      .filter((j) =>
        (j.partidos || []).some(
          (p) =>
            p.resultado &&
            Number.isFinite(Number(p.resultado.local)) &&
            Number.isFinite(Number(p.resultado.visitante))
        )
      )
      .map((j) => Number(j.numero))
      .filter(Number.isFinite);

    const jornadaClasificacion = jornadasConResultados.length
      ? Math.max(...jornadasConResultados)
      : 1;

    console.log('Clasificación oficial solicitada para jornada:', jornadaClasificacion);

    let rows = [];
    let lastError = null;

    for (const url of CLASIF_URLS(jornadaClasificacion)) {
      try {
        const html = await client.fetchHtml(url, (body) => {
          const upper = norm(body);
          const presentes = eqs.filter((x) => upper.includes(norm(x))).length;
          if (presentes < 14) {
            throw new Error(`HTML de clasificación incompleto (${presentes}/16 equipos).`);
          }
        });

        const rawRows = extraerFilasHtml(html);
        const candidatas = [];
        const seen = new Set();

        for (const cells of rawRows) {
          const hit = matchEquipo(cells, eqs);
          if (!hit) continue;
          const k = norm(hit.equipo);
          if (seen.has(k)) continue;
          seen.add(k);
          candidatas.push({ cells, hit });
        }

        if (candidatas.length === 16) {
          rows = candidatas;
          break;
        }
        lastError = new Error(`Clasificación: ${candidatas.length}/16 equipos detectados.`);
      } catch (err) {
        lastError = err;
      }
    }

    if (rows.length !== 16) {
      throw lastError || new Error('No pude abrir la clasificación oficial FUTGAL.');
    }

    const ptsCol = detectarPts(rows, calc);

    const clasif = rows.map((r, i) => {
      const c = calc.get(norm(r.hit.equipo)) || {};
      const pts = parseNum(r.cells[ptsCol]);
      if (pts === null || !Number.isInteger(pts)) {
        throw new Error('Puntos no legibles para ' + r.hit.equipo);
      }

      return {
        pos: i + 1,
        equipo: r.hit.equipo,
        pts,
        pj: c.pj || 0,
        g: c.g || 0,
        e: c.e || 0,
        p: c.p || 0,
        gf: c.gf || 0,
        gc: c.gc || 0,
        dg: (c.gf || 0) - (c.gc || 0),
        puntosCalculados: c.pts || 0,
        ajustePuntos: pts - (c.pts || 0),
        fuente: 'FUTGAL_OFICIAL'
      };
    });

    const liceo = clasif.find((x) => norm(x.equipo) === norm('LICEO DE MONELOS S.D.'));
    console.log(
      'Liceo de Monelos:',
      liceo ? `${liceo.pts} pts (ajuste ${liceo.ajustePuntos})` : 'no detectado'
    );

    const anteriorArchivo = readJson(clasifPath, null);
    const sinCambiosClasif =
      clasificacionesIguales(comp.clasificacionOficial, clasif) &&
      anteriorArchivo &&
      Number(anteriorArchivo.jornada) === jornadaClasificacion &&
      clasificacionesIguales(anteriorArchivo.filas, clasif);

    const esCronAutomatico = process.env.GITHUB_EVENT_NAME === 'schedule';
    const huboCambiosPrevios = Boolean(options.huboCambiosDeportivos);

    const ahoraIso = new Date().toISOString();
    const fechaFinal =
      esCronAutomatico && !huboCambiosPrevios && sinCambiosClasif && comp.fechaClasificacionOficial
        ? comp.fechaClasificacionOficial
        : ahoraIso;

    comp.clasificacionOficial = clasif;
    comp.fechaClasificacionOficial = fechaFinal;
    comp.fuenteClasificacionOficial = 'FUTGAL';

    if (!options.deferWrite) {
      writeJson(compPath, comp);
    }

    writeJson(clasifPath, {
      fechaExtraccion:
        esCronAutomatico && !huboCambiosPrevios && sinCambiosClasif && anteriorArchivo?.fechaExtraccion
          ? anteriorArchivo.fechaExtraccion
          : fechaFinal,
      fuente: 'FUTGAL',
      jornada: jornadaClasificacion,
      filas: clasif
    });

    console.log('Clasificación oficial FUTGAL: 16/16 OK');
    return {
      clasif,
      jornada: jornadaClasificacion,
      huboCambiosClasif: !sinCambiosClasif
    };
  } finally {
    if (ownClient) client.close();
  }
}

if (require.main === module) {
  actualizarClasificacionOficial().catch((err) => {
    console.error(err.stack || err.message);
    process.exit(1);
  });
}

module.exports = {
  actualizarClasificacionOficial
};
