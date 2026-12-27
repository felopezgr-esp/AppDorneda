'use strict';
/**
 * actualizar-futgal-rapido.js
 * Actualización SÚPER RÁPIDA de FUTGAL (100% HTTP directo + Keep-Alive, sin Playwright).
 *
 * Cubre todas las variables reales de competición:
 * 1. Partidos Suspendidos ("Suspensión Masiva"), Aplazados, En juego, Provisionales o Cerrados.
 * 2. Parones (Navidad, Carnaval, Semana Santa) y jornadas pasadas con partidos aplazados pendientes.
 * 3. Cambios de fecha, hora o campo en la jornada actual y en la inmediata siguiente.
 * 4. Desofuscación dinámica de marcadores Novanet (ntype, CSS, honeypots, marcadores de 2 dígitos 10+).
 * 5. Protección estricta de actas ya auditadas (p.ej. sanciones de Comité) y de fechas válidas.
 * 6. Modo unificado `--con-clasificacion` para actualizar jornadas + clasificación oficial en una sola sesión TLS (< 1s).
 */

const fs = require('node:fs');
const {
  FutgalHttpClient,
  cleanText,
  extractResultadoSpans,
  extractNovanetArray,
  decodeScoreSpan
} = require('./futgal-http');
const { actualizarClasificacionOficial } = require('./actualizar-clasificacion-oficial');

const COMP_BASE =
  'https://www.futgal.es/pnfg/NPcd/NFG_CmpJornada?' +
  'cod_primaria=1000120' +
  '&CodCompeticion=26991153' +
  '&CodGrupo=28251751' +
  '&CodTemporada=22' +
  '&cod_agrupacion=1' +
  '&Sch_Codigo_Delegacion=1' +
  '&Sch_Tipo_Juego=1';

const DIA_MS = 24 * 60 * 60 * 1000;

function clean(s) {
  return cleanText(s);
}

function limpiarNombreEquipo(s) {
  return clean(s).replace(
    /^(?:última|ultima)\s+actualizaci[oó]n\s+\d{1,2}:\d{2}\s*h(?:\s*\([^)]*\))?\s*[-–—]\s*/i,
    ''
  );
}

function norm(s) {
  return limpiarNombreEquipo(s)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLocaleLowerCase('es')
    .replace(/[^a-z0-9ñ]+/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function readJson(path, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(path, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(path, value) {
  fs.writeFileSync(path, JSON.stringify(value, null, 2) + '\n', 'utf8');
}

function fechaTimestamp(valor) {
  const m = String(valor || '').match(/^(\d{2})-(\d{2})-(\d{4})$/);
  if (!m) return null;
  return new Date(
    Number(m[3]),
    Number(m[2]) - 1,
    Number(m[1]),
    12, 0, 0, 0
  ).getTime();
}

function rangoSemanaActual(ahoraDate = new Date()) {
  const dia = ahoraDate.getDay();
  const deltaLunes = dia === 0 ? -6 : 1 - dia;

  const inicio = new Date(
    ahoraDate.getFullYear(),
    ahoraDate.getMonth(),
    ahoraDate.getDate() + deltaLunes,
    0, 0, 0, 0
  );

  const fin = new Date(
    inicio.getFullYear(),
    inicio.getMonth(),
    inicio.getDate() + 6,
    23, 59, 59, 999
  );

  return {
    inicio: inicio.getTime(),
    fin: fin.getTime(),
    ahora: ahoraDate.getTime()
  };
}

function tieneResultadoValido(p) {
  return Boolean(
    p &&
    p.resultado &&
    Number.isInteger(Number(p.resultado.local)) &&
    Number.isInteger(Number(p.resultado.visitante))
  );
}

/**
 * Selecciona de forma inteligente las jornadas que pueden tener novedades:
 * - Prioritarias (obligatorias):
 *   1. Jornada(s) con partidos en la semana actual o ventana reciente [-4d, +4d].
 *   2. Jornadas ya iniciadas/pasadas que tengan partidos pendientes, suspendidos, aplazados o en juego (ej. J14).
 * - Secundarias (oportunistas, no bloqueantes):
 *   3. Próxima jornada futura inmediata (para captar nuevos horarios/campos publicados en jueves/viernes o parones).
 */
function seleccionarPlanJornadas(comp, overrideStr = '') {
  const limpioOverride = String(overrideStr || '').trim();
  if (limpioOverride) {
    const manuales = [
      ...new Set(
        limpioOverride
          .split(/[,\s]+/)
          .map((x) => Number(x))
          .filter((n) => Number.isInteger(n) && n >= 1 && n <= 30)
      )
    ].sort((a, b) => a - b);

    if (manuales.length) {
      return {
        principal: manuales[0],
        obligatorias: manuales,
        opcionales: [],
        todas: manuales
      };
    }
  }

  const rango = rangoSemanaActual();
  const ahora = rango.ahora;

  const obligatoriasSet = new Set();
  const opcionalesSet = new Set();
  const resumen = [];

  for (const j of comp.jornadas || []) {
    const numero = Number(j.numero);
    if (!Number.isInteger(numero)) continue;

    const partidos = j.partidos || [];
    const fechas = partidos
      .map((p) => fechaTimestamp(p.fecha))
      .filter(Number.isFinite);

    if (!fechas.length) continue;

    const minFecha = Math.min(...fechas);
    const maxFecha = Math.max(...fechas);
    const centro = fechas.reduce((a, b) => a + b, 0) / fechas.length;
    const enSemana = fechas.filter((t) => t >= rango.inicio && t <= rango.fin).length;
    const enVentanaCercana = fechas.some(
      (t) => t >= ahora - 4 * DIA_MS && t <= ahora + 4 * DIA_MS
    );
    const pendientes = partidos.filter((p) => !tieneResultadoValido(p)).length;
    const tieneEstadoAbierto = partidos.some((p) =>
      ['SUSPENDIDO', 'APLAZADO', 'EN_JUEGO'].includes(String(p.estadoFederativo || '')) &&
      !tieneResultadoValido(p)
    );

    resumen.push({
      numero,
      minFecha,
      maxFecha,
      centro,
      enSemana,
      enVentanaCercana,
      pendientes,
      tieneEstadoAbierto,
      distancia: Math.abs(centro - ahora)
    });

    // 1. Partidos de esta semana o a ±4 días (incluye intersemanales y partidos recién jugados)
    if (enSemana > 0 || enVentanaCercana) {
      obligatoriasSet.add(numero);
    }

    // 2. Jornadas pasadas o actuales que aún tienen partidos sin marcador (suspendidos / aplazados / sin cerrar)
    if ((minFecha <= ahora + 2 * DIA_MS && pendientes > 0) || tieneEstadoAbierto) {
      obligatoriasSet.add(numero);
    }
  }

  // 3. Próxima jornada futura con partidos pendientes (horarios publicados jueves/viernes o durante parón)
  const futuras = resumen
    .filter((x) => x.maxFecha > ahora && x.pendientes > 0)
    .sort((a, b) => a.minFecha - b.minFecha || a.numero - b.numero);

  if (futuras.length) {
    const prox = futuras[0];
    if (!obligatoriasSet.has(prox.numero)) {
      // Si la próxima jornada es en <= 8 días y no hay otra jornada esta semana, tratarla como principal
      if (obligatoriasSet.size === 0 || prox.minFecha <= ahora + 8 * DIA_MS) {
        opcionalesSet.add(prox.numero);
      } else {
        opcionalesSet.add(prox.numero);
      }
    }
  }

  // 4. Respaldo absoluto si no hubiera ninguna obligatoria (p.ej. pretemporada o postemporada)
  if (obligatoriasSet.size === 0) {
    const masCercana = resumen
      .slice()
      .sort((a, b) => a.distancia - b.distancia || a.numero - b.numero)[0];

    if (!masCercana) {
      throw new Error('Modo súper rápido: no pude determinar ninguna jornada objetivo.');
    }
    obligatoriasSet.add(masCercana.numero);
    opcionalesSet.delete(masCercana.numero);
  }

  // Limitar a un máximo de 5 jornadas para mantener latencia < 0.5s
  const obligatorias = [...obligatoriasSet].sort((a, b) => a - b).slice(0, 4);
  const opcionales = [...opcionalesSet]
    .filter((n) => !obligatorias.includes(n))
    .sort((a, b) => a - b)
    .slice(0, Math.max(0, 5 - obligatorias.length));

  const deEstaSemana = resumen
    .filter((x) => x.enSemana > 0 && obligatorias.includes(x.numero))
    .sort((a, b) => b.enSemana - a.enSemana || a.distancia - b.distancia);

  const principal = deEstaSemana.length
    ? deEstaSemana[0].numero
    : obligatorias[obligatorias.length - 1];

  const todas = [...new Set([...obligatorias, ...opcionales])].sort((a, b) => a - b);

  return {
    principal,
    obligatorias,
    opcionales,
    todas
  };
}

function detectarNumeroJornadaHtml(html) {
  const Patrones = [
    /<h3[^>]*class=["']?jornada["']?[^>]*>[\s\S]{0,60}?Jornada[\s\S]{0,30}?(\d+)/i,
    /Selecciona\(\s*document\.getElementById\(["']jornada["']\)\s*,\s*["'](\d+)["']\s*\)/i,
    /[?&]codjornada=(\d+)/i,
    /\bJornada\s+(\d+)\b/i
  ];

  for (const re of Patrones) {
    const m = String(html || '').match(re);
    if (m && Number.isInteger(Number(m[1]))) {
      return Number(m[1]);
    }
  }
  return null;
}

function detectarEstadoFederativo(tableHtml, tieneMarcador) {
  if (
    /Partido\s+Suspendido/i.test(tableHtml) ||
    /<span[^>]*class=["']?icon_text["']?[^>]*>\s*Suspendid[oa]/i.test(tableHtml)
  ) {
    return tieneMarcador ? 'CERRADO' : 'SUSPENDIDO';
  }

  if (
    /Partido\s+Aplazado/i.test(tableHtml) ||
    /<span[^>]*class=["']?icon_text["']?[^>]*>\s*Aplazad[oa]/i.test(tableHtml)
  ) {
    return tieneMarcador ? 'CERRADO' : 'APLAZADO';
  }

  if (/wid2_resultado_enjuego|cubo_noacaba|\bEn\s+juego\b/i.test(tableHtml)) {
    return 'EN_JUEGO';
  }

  if (/wid2_resultado_cerrada|cubo_cerrada/i.test(tableHtml)) {
    return 'CERRADO';
  }

  return tieneMarcador ? 'PROVISIONAL' : 'PROGRAMADO';
}

function extraerJornadaDesdeHtml(html) {
  const dArray = extractNovanetArray(html);
  const jornada = detectarNumeroJornadaHtml(html);
  const partidos = [];

  const blocks = String(html || '')
    .split(/<table\b[^>]*width=["']?100%["']?[^>]*>/i)
    .slice(1);

  for (const rawBlock of blocks) {
    const endIdx = rawBlock.search(/<\/table>/i);
    const tableHtml = endIdx >= 0 ? rawBlock.slice(0, endIdx) : rawBlock;
    if (!/NFG_VisEquipos/i.test(tableHtml)) continue;

    // 1. Equipos (local y visitante) desde enlaces oficiales NFG_VisEquipos
    const equiposMatch = [
      ...tableHtml.matchAll(
        /NFG_VisEquipos\?[^"'>]*Codigo_Equipo=(\d+)["'][^>]*>([\s\S]*?)<\/a>/gi
      )
    ].map((m) => ({
      id: m[1],
      nombre: limpiarNombreEquipo(m[2].replace(/<[^>]+>/g, ' '))
    })).filter((x) => x.nombre);

    if (equiposMatch.length < 2) continue;

    const local = equiposMatch[0].nombre;
    const visitante = equiposMatch[1].nombre;

    // 2. Fecha y hora desde <span class=horario>
    let fecha = null;
    let hora = null;
    for (const hm of tableHtml.matchAll(
      /<span\b[^>]*class=["']?[^"'>]*\bhorario\b[^"'>]*["']?[^>]*>([\s\S]*?)<\/span>/gi
    )) {
      const val = clean(hm[1].replace(/<[^>]+>/g, ' '));
      if (/^\d{2}-\d{2}-\d{4}$/.test(val)) {
        fecha = val;
      } else if (/^\d{1,2}:\d{2}$/.test(val)) {
        hora = val;
      }
    }

    // Respaldo de fecha si cambiase la clase CSS
    if (!fecha) {
      const fm = tableHtml.match(/\b(\d{2}-\d{2}-\d{4})\b/);
      if (fm) fecha = fm[1];
    }

    // 3. Campo desde enlace oficial NFG_VisCampos
    let campo = null;
    const campoMatch = tableHtml.match(
      /NFG_VisCampos\?[^"'>]*Codigo_Campo=\d+["'][^>]*>([\s\S]*?)<\/a>/i
    );
    if (campoMatch) {
      campo = clean(campoMatch[1].replace(/<[^>]+>/g, ' ')) || null;
    }

    // 4. Marcador (desofuscación Novanet ntype / CSS / texto directo con balanceo real de <span>)
    const scoreSpans = extractResultadoSpans(tableHtml);

    let gl = null;
    let gv = null;

    if (scoreSpans.length >= 2) {
      gl = decodeScoreSpan(scoreSpans[0], tableHtml, dArray);
      gv = decodeScoreSpan(scoreSpans[1], tableHtml, dArray);
    } else {
      // Respaldo si FUTGAL publicase marcador plano en <h4><strong>X - Y</strong></h4>
      const h4 = tableHtml.match(/<h4[^>]*>\s*<strong[^>]*>([\s\S]*?)<\/strong>\s*<\/h4>/i);
      if (h4) {
        const plainScore = clean(
          h4[1]
            .replace(/<script[\s\S]*?<\/script>/gi, '')
            .replace(/<style[\s\S]*?<\/style>/gi, '')
            .replace(/<[^>]+>/g, ' ')
        );
        const sm = plainScore.match(/^(\d{1,2})\s*-\s*(\d{1,2})$/);
        if (sm) {
          gl = Number(sm[1]);
          gv = Number(sm[2]);
        }
      }
    }

    const tieneMarcador =
      Number.isInteger(gl) && gl >= 0 && Number.isInteger(gv) && gv >= 0;

    const resultado = tieneMarcador
      ? {
          local: gl,
          visitante: gv,
          texto: `${gl}-${gv}`,
          fuente: 'FUTGAL_JORNADA_RAPIDA'
        }
      : null;

    // 5. Enlace de acta si ya está publicada en la tabla de jornada
    const actaMatch = tableHtml.match(/[?&](?:CodActa|cod_acta)=(\d+)/i);
    const codActa = actaMatch ? actaMatch[1] : '';
    const actaUrlDetectada = codActa
      ? `https://www.futgal.es/pnfg/NPcd/NFG_CmpPartido?cod_primaria=1000120&CodActa=${codActa}&cod_acta=${codActa}`
      : '';

    // 6. Estado federativo real (SUSPENDIDO, APLAZADO, EN_JUEGO, CERRADO, PROGRAMADO)
    const estadoFederativo = detectarEstadoFederativo(tableHtml, tieneMarcador);

    partidos.push({
      local,
      visitante,
      fecha,
      hora,
      campo,
      resultado,
      codActa,
      actaUrlDetectada,
      estadoFederativo
    });
  }

  return { jornada, partidos };
}

function validarExtraida(extra, esperada) {
  if (extra.jornada !== esperada) {
    throw new Error(
      `Modo súper rápido: FUTGAL devolvió J${extra.jornada} y esperaba J${esperada}.`
    );
  }

  if (!Array.isArray(extra.partidos) || extra.partidos.length !== 8) {
    throw new Error(
      `Modo súper rápido: J${esperada} partidos detectados ${extra.partidos?.length || 0}/8.`
    );
  }

  const equipos = extra.partidos.flatMap((p) => [norm(p.local), norm(p.visitante)]).filter(Boolean);
  if (new Set(equipos).size !== 16) {
    throw new Error(
      `Modo súper rápido: J${esperada} no contiene 16 equipos distintos (${new Set(equipos).size}/16).`
    );
  }
}

function clavePartido(local, visitante) {
  return norm(local) + '|||' + norm(visitante);
}

function equiposCoincidenFlexible(a, b) {
  const na = norm(a);
  const nb = norm(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  return (na.includes(nb) || nb.includes(na)) && Math.min(na.length, nb.length) >= 6;
}

function buscarPartidoEnJornada(partidosBase, live) {
  const clave = clavePartido(live.local, live.visitante);
  for (const p of partidosBase) {
    if (clavePartido(p.local, p.visitante) === clave) return p;
  }
  for (const p of partidosBase) {
    if (
      equiposCoincidenFlexible(p.local, live.local) &&
      equiposCoincidenFlexible(p.visitante, live.visitante)
    ) {
      return p;
    }
  }
  return null;
}

function aplicarJornadaACompeticion(comp, numero, extra) {
  const jornada = (comp.jornadas || []).find(
    (j) => Number(j.numero) === Number(numero)
  );

  if (!jornada) {
    throw new Error(`Modo súper rápido: J${numero} no existe en competicion.json.`);
  }

  let resultadosLeidos = 0;
  let suspendidosOAplazados = 0;
  let cambios = 0;

  for (const live of extra.partidos) {
    const actual = buscarPartidoEnJornada(jornada.partidos || [], live);

    if (!actual) {
      throw new Error(
        `Modo súper rápido: partido no reconocido en J${numero}: ${live.local} - ${live.visitante}`
      );
    }

    const snapshotAntes = JSON.stringify({
      fecha: actual.fecha,
      hora: actual.hora,
      campo: actual.campo,
      estado: actual.estado,
      estadoFederativo: actual.estadoFederativo || null,
      actaUrlDetectada: actual.actaUrlDetectada || null,
      res: actual.resultado ? `${actual.resultado.local}-${actual.resultado.visitante}` : null
    });

    // Preservar nombres canónicos de competicion.json para garantizar 100% compatibilidad con asegurar-integridad.js
    if (/^\d{2}-\d{2}-\d{4}$/.test(String(live.fecha || ''))) {
      actual.fecha = live.fecha;
    }

    if (live.hora && /^\d{1,2}:\d{2}$/.test(live.hora)) {
      actual.hora = live.hora;
    } else if (live.hora === null) {
      actual.hora = null;
    }

    if (live.campo) {
      actual.campo = live.campo;
    }

    if (live.estadoFederativo && live.estadoFederativo !== 'PROGRAMADO') {
      actual.estadoFederativo = live.estadoFederativo;
    } else if (actual.estadoFederativo) {
      delete actual.estadoFederativo;
    }

    if (
      live.estadoFederativo === 'SUSPENDIDO' ||
      live.estadoFederativo === 'APLAZADO'
    ) {
      suspendidosOAplazados++;
    }

    if (live.actaUrlDetectada && (!actual.acta || !actual.acta.url)) {
      actual.actaUrlDetectada = live.actaUrlDetectada;
    } else if (actual.acta && actual.acta.url && actual.actaUrlDetectada) {
      delete actual.actaUrlDetectada;
    }

    const tieneActaIntegrada = Boolean(
      actual.actaDisponible === true && actual.acta && actual.acta.url
    );

    if (live.resultado) {
      resultadosLeidos++;

      // Si el partido ya tiene acta arbitral auditada e integrada (p.ej. J5 Liceo-Curtis 1-0 con sanción en clasificación),
      // respetamos el resultado validado del acta y su estado FINALIZADO.
      if (tieneActaIntegrada && actual.resultado) {
        actual.estado = 'FINALIZADO';
      } else {
        actual.resultado = live.resultado;
        actual.estado = tieneActaIntegrada ? 'FINALIZADO' : 'PROGRAMADO';
      }
    } else if (!tieneActaIntegrada && (live.estadoFederativo === 'SUSPENDIDO' || live.estadoFederativo === 'APLAZADO')) {
      // Si un partido sin acta fue suspendido/aplazado sin marcador válido
      actual.resultado = null;
      actual.estado = 'PROGRAMADO';
    }

    const snapshotDespues = JSON.stringify({
      fecha: actual.fecha,
      hora: actual.hora,
      campo: actual.campo,
      estado: actual.estado,
      estadoFederativo: actual.estadoFederativo || null,
      actaUrlDetectada: actual.actaUrlDetectada || null,
      res: actual.resultado ? `${actual.resultado.local}-${actual.resultado.visitante}` : null
    });

    if (snapshotAntes !== snapshotDespues) {
      cambios++;
    }
  }

  if (cambios > 0 || !jornada.fuenteActualizacion) {
    jornada.fuenteActualizacion = 'FUTGAL_SUPER_RAPIDA';
    jornada.fechaActualizacionRapida = new Date().toISOString();
  }

  return { resultadosLeidos, suspendidosOAplazados, cambios };
}

function actualizarCheckpoint(path, extrasMap, jornadasObjetivo, huboCambios) {
  const cp = readJson(path, null);
  if (!cp || !Array.isArray(cp.jornadas)) return;

  let cambiosCp = 0;

  for (const [numero, extra] of extrasMap.entries()) {
    const j = cp.jornadas.find((x) => Number(x.numero) === Number(numero));
    if (!j || !Array.isArray(j.partidos)) continue;

    for (const live of extra.partidos) {
      const p = buscarPartidoEnJornada(j.partidos, live);
      if (!p) continue;

      const antes = JSON.stringify({
        fecha: p.fecha,
        hora: p.hora,
        campo: p.campo,
        res: p.resultado ? `${p.resultado.local}-${p.resultado.visitante}` : null
      });

      if (/^\d{2}-\d{2}-\d{4}$/.test(String(live.fecha || ''))) {
        p.fecha = live.fecha;
      }
      if (live.hora && /^\d{1,2}:\d{2}$/.test(live.hora)) {
        p.hora = live.hora;
      } else if (live.hora === null) {
        p.hora = null;
      }
      if (live.campo) {
        p.campo = live.campo;
      }

      const tieneActa = Boolean(p.actaDisponible === true && p.acta && p.acta.url);
      if (live.resultado && !(tieneActa && p.resultado)) {
        p.resultado = live.resultado;
      }

      const despues = JSON.stringify({
        fecha: p.fecha,
        hora: p.hora,
        campo: p.campo,
        res: p.resultado ? `${p.resultado.local}-${p.resultado.visitante}` : null
      });

      if (antes !== despues) cambiosCp++;
    }
  }

  const esCronAutomatico = process.env.GITHUB_EVENT_NAME === 'schedule';
  if (esCronAutomatico && !huboCambios && cambiosCp === 0) {
    return;
  }

  cp.fecha = new Date().toISOString();
  cp.modoActualizacion = 'fast';
  cp.jornadasObjetivoRapido = jornadasObjetivo;

  writeJson(path, cp);
}

async function mapConcurrente(items, concurrencia, worker) {
  const resultados = new Array(items.length);
  let cursor = 0;

  async function consumidor() {
    while (cursor < items.length) {
      const idx = cursor++;
      resultados[idx] = await worker(items[idx], idx);
    }
  }

  const n = Math.min(concurrencia, items.length);
  await Promise.all(Array.from({ length: n }, () => consumidor()));
  return resultados;
}

async function ejecutarSuperRapida(options = {}) {
  const t0 = Date.now();
  const args = process.argv.slice(2);
  const conClasificacion =
    Boolean(options.conClasificacion) || args.includes('--con-clasificacion');
  const argJornadas = args.find((a) => !a.startsWith('--')) || process.env.FUTGAL_JORNADAS || '';

  const comp = readJson('competicion.json', null);
  if (!comp || !Array.isArray(comp.jornadas) || comp.jornadas.length !== 30) {
    throw new Error('Modo súper rápido: competicion.json no contiene las 30 jornadas.');
  }

  const plan = seleccionarPlanJornadas(comp, argJornadas);

  console.log('==========================================');
  console.log(' FUTGAL SÚPER RÁPIDA · HTTP DIRECTO');
  console.log(` Jornada principal: J${plan.principal}`);
  console.log(` Jornadas revisadas: ${plan.todas.map((n) => 'J' + n).join(', ')}`);
  console.log(
    conClasificacion
      ? ' Incluye clasificación oficial en la misma sesión TLS'
      : ' Sin actas · sin goleadores'
  );
  console.log('==========================================');

  const client = new FutgalHttpClient({ timeoutMs: 12000, maxRetries: 4 });

  try {
    // 1. Inicializar cookie JSESSIONID una sola vez
    await client.ensureSession(false);

    // 2. Descargar en paralelo las jornadas objetivo (concurrencia 3)
    const descargas = await mapConcurrente(plan.todas, 3, async (numero) => {
      const esObligatoria = plan.obligatorias.includes(numero);
      const url = `${COMP_BASE}&CodJornada=${numero}`;
      try {
        const html = await client.fetchHtml(url, (body) => {
          const extra = extraerJornadaDesdeHtml(body);
          validarExtraida(extra, numero);
        });
        const extra = extraerJornadaDesdeHtml(html);
        validarExtraida(extra, numero);
        return { numero, ok: true, extra };
      } catch (err) {
        if (esObligatoria) throw err;
        console.warn(
          `AVISO: J${numero} (opcional/futura) no pudo leerse (${err.message}); se conserva intacta.`
        );
        return { numero, ok: false, error: err };
      }
    });

    const exitosas = descargas.filter((d) => d.ok);
    const extrasMap = new Map();
    let totalCambiosJornadas = 0;
    let resultadosPrincipal = 0;

    for (const item of exitosas) {
      extrasMap.set(item.numero, item.extra);
      const stats = aplicarJornadaACompeticion(comp, item.numero, item.extra);
      totalCambiosJornadas += stats.cambios;
      if (item.numero === plan.principal) {
        resultadosPrincipal = stats.resultadosLeidos;
      }

      const notaSusp =
        stats.suspendidosOAplazados > 0
          ? ` · ${stats.suspendidosOAplazados} suspendido(s)/aplazado(s)`
          : '';
      console.log(
        `J${item.numero}: 8/8 partidos · ${stats.resultadosLeidos} marcador(es) visibles${notaSusp} · ${stats.cambios} cambio(s).`
      );
    }

    const jornadasActualizadas = exitosas.map((d) => d.numero);
    let huboCambiosClasif = false;

    if (conClasificacion) {
      try {
        const resClasif = await actualizarClasificacionOficial({
          client,
          comp,
          huboCambiosDeportivos: totalCambiosJornadas > 0,
          deferWrite: true
        });
        huboCambiosClasif = resClasif.huboCambiosClasif;
      } catch (err) {
        console.warn(
          `AVISO: Falló clasificación en vivo (${err.message}). Se conserva la última clasificación oficial válida.`
        );
        const anterior = readJson('clasificacion-oficial.json', null) ||
          readJson('../../clasificacion-oficial.json', null);
        if (anterior && Array.isArray(anterior.filas) && anterior.filas.length === 16) {
          comp.clasificacionOficial = anterior.filas;
          comp.fechaClasificacionOficial =
            comp.fechaClasificacionOficial || anterior.fechaExtraccion || new Date().toISOString();
          comp.fuenteClasificacionOficial = comp.fuenteClasificacionOficial || 'FUTGAL';
        }
      }
    }

    const huboCambiosTotales = totalCambiosJornadas > 0 || huboCambiosClasif;
    const esCronAutomatico = process.env.GITHUB_EVENT_NAME === 'schedule';

    if (!(esCronAutomatico && !huboCambiosTotales)) {
      const ahoraIso = new Date().toISOString();
      comp.fechaExtraccion = ahoraIso;
      comp.modoActualizacion = 'fast';
      comp.jornadasObjetivoRapido = jornadasActualizadas;
      comp.ultimaActualizacionRapida = {
        fecha: ahoraIso,
        jornada: plan.principal,
        jornadasRevisadas: jornadasActualizadas,
        partidos: jornadasActualizadas.length * 8,
        resultadosLeidos: resultadosPrincipal,
        cambiosDetectados: totalCambiosJornadas,
        actasConsultadas: 0,
        goleadoresActualizados: false
      };

      writeJson('competicion.json', comp);
    } else {
      console.log('Cron automático sin cambios deportivos en FUTGAL: no se alteran marcas de tiempo.');
    }

    actualizarCheckpoint(
      'checkpoint-calendario.json',
      extrasMap,
      jornadasActualizadas,
      huboCambiosTotales
    );

    actualizarCheckpoint(
      'checkpoint-calendario-parcial.json',
      extrasMap,
      jornadasActualizadas,
      huboCambiosTotales
    );

    console.log(`Tiempo total HTTP: ${Date.now() - t0} ms`);
    console.log('SÚPER RÁPIDA OK');
  } finally {
    client.close();
  }
}

if (require.main === module) {
  ejecutarSuperRapida().catch((err) => {
    console.error(err.stack || err.message);
    process.exit(1);
  });
}

module.exports = {
  ejecutarSuperRapida,
  seleccionarPlanJornadas,
  extraerJornadaDesdeHtml
};
