'use strict';
/*
 * AppDorneda FUTGAL - barrera anti-regresión para el dato oficial.
 * Uso (desde raíz del repositorio):
 *   node tools/futgal/asegurar-integridad.js base
 *   node tools/futgal/asegurar-integridad.js comprobar [HEAD|origin/main]
 * No modifica ficheros ni extrae información de FUTGAL.
 */
const fs = require('node:fs');
const cp = require('node:child_process');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../..');
const mode = process.argv[2] || 'comprobar';
const baseRef = process.argv[3] || 'HEAD';
const EXPECTED = { jornadas: 30, partidos: 240, equipos: 16 };

function fail(message) { throw new Error('BLOQUEADA PUBLICACION FUTGAL: ' + message); }
function load(file) {
  try { return JSON.parse(fs.readFileSync(path.join(ROOT, file), 'utf8')); }
  catch (e) { fail('No se puede leer ' + file + ': ' + e.message); }
}
function norm(value) {
  return String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim().replace(/\s+/g, ' ');
}
function key(j, p) {
  return String(j.numero) + '|' + norm(p.local) + '|' + norm(p.visitante);
}
function urlActa(p) {
  return String(p?.acta?.url || '').trim();
}
function countAndMap(data, label) {
  if (!data || data.fuente !== 'FUTGAL' || data.temporada !== '2026-2027')
    fail(label + ': fuente o temporada inválida');
  if (!Array.isArray(data.jornadas) || data.jornadas.length !== EXPECTED.jornadas)
    fail(label + ': no hay 30 jornadas');
  const ids = new Set();
  const actas = new Map();
  const partidos = new Set();
  let n = 0;
  for (const j of data.jornadas) {
    const no = Number(j.numero);
    if (!Number.isInteger(no) || no < 1 || no > 30 || ids.has(no))
      fail(label + ': jornada repetida o inválida: ' + j.numero);
    ids.add(no);
    if (!Array.isArray(j.partidos) || j.partidos.length !== 8)
      fail(label + ': J' + no + ' no contiene 8 partidos');
    const teams = [];
    for (const p of j.partidos) {
      if (!p?.local || !p?.visitante) fail(label + ': partido sin equipos J' + no);
      const k = key(j,p);
      if (partidos.has(k)) fail(label + ': partido duplicado ' + k);
      partidos.add(k);
      teams.push(norm(p.local),norm(p.visitante));
      n++;
      const url = urlActa(p);
      if (p.actaDisponible === true && !url)
        fail(label + ': acta declarada como disponible, sin datos: ' + k);
      if (p.estado === 'FINALIZADO' && (!url || !p.resultado))
        fail(label + ': partido finalizado sin acta o marcador: ' + k);
      if (url) {
        const id = /[?&](?:CodActa|cod_acta)=(\d+)/i.exec(url)?.[1];
        if (!id) fail(label + ': URL de acta no reconocida: ' + k);
        if (actas.has(id)) fail(label + ': acta repetida: ' + id);
        actas.set(id, { key:k, url, resultado:p.resultado?.texto || '' });
      }
    }
    if (new Set(teams).size !== EXPECTED.equipos)
      fail(label + ': J' + no + ' no contiene 16 equipos distintos');
  }
  if (n !== EXPECTED.partidos || Number(data.totalPartidos) !== n ||
      Number(data.totalJornadas) !== 30 || Number(data.totalEquipos) !== 16)
    fail(label + ': calendario o cabeceras inconsistentes');
  if (Number(data.totalActasIntegradas) !== actas.size ||
      Number(data.totalActasDetectadas) !== actas.size)
    fail(label + ': actas reales ' + actas.size +
      ' frente a cabeceras ' + data.totalActasIntegradas + '/' + data.totalActasDetectadas);
  return actas;
}
function assertSameActas(original, next, ref) {
  for (const [id, old] of original) {
    const now = next.get(id);
    if (!now) fail('Desaparece el acta ' + id + ' (' + old.key + ') respecto de ' + ref);
    if (now.key !== old.key)
      fail('El acta ' + id + ' cambia de partido: ' + old.key + ' => ' + now.key);
  }
}
function readGitRef(ref) {
  if (!['HEAD', 'origin/main'].includes(ref)) fail('Ref no permitida: ' + ref);
  try {
    return JSON.parse(cp.execFileSync('git', ['show', ref + ':competicion.json'], {
      cwd: ROOT, encoding:'utf8', maxBuffer: 15 * 1024 * 1024
    }));
  } catch (e) { fail('No se puede consultar el archivo base en ' + ref); }
}
function main() {
  if (mode !== 'base' && mode !== 'comprobar') fail('Modo desconocido: ' + mode);
  const candidate = load('competicion.json');
  const current = countAndMap(candidate, 'competicion.json público');
  const validation = load('validacion-competicion.json');
  if (!validation.todasCorrectas || !Array.isArray(validation.erroresGlobales) ||
      validation.erroresGlobales.length)
    fail('El informe de auditoría completa no está validado');
  const lastValid = Number(validation.actasIntegradas);
  if (!Number.isInteger(lastValid) || current.size < lastValid)
    fail('Se conservan ' + current.size + ' actas, pero la última auditoría válida tiene ' + lastValid);
  if (mode === 'base') {
    console.log('BASE OFICIAL VALIDADA: ' + current.size + ' actas protegidas.');
    return;
  }
  const internal = load('tools/futgal/competicion.json');
  const internalActs = countAndMap(internal, 'copia interna');
  if (fs.readFileSync(path.join(ROOT,'competicion.json'),'utf8') !==
      fs.readFileSync(path.join(ROOT,'tools/futgal/competicion.json'),'utf8'))
    fail('La copia pública y la copia interna no son idénticas');
  const original = countAndMap(readGitRef(baseRef), 'versión anterior en ' + baseRef);
  assertSameActas(original, current, baseRef);
  if (internalActs.size !== current.size) fail('Copia interna con distinto número de actas');
  console.log('PROTECCION FUTGAL OK: ' + current.size + ' actas; ninguna acta borrada de ' + baseRef + '.');
}
try { main(); }
catch(e) { console.error(e.message || e); process.exit(1); }
