// Precalcula en Supabase los resultados que la web pide al abrir cada pantalla (catálogos de segmentación,
// analítica, historial, segmentación sin filtros) y los guarda en c98_get.cache_dims. Sin esto, la primera
// visita tras cada carga de datos recorre la tabla de leads y puede tardar decenas de segundos.
// Ejecutar después de cada copia de datos a Supabase (copy_datos.py). Desde la raíz del repo:
//   node tools/supabase/cache_dims.mjs
// Lee SUPABASE_DB_URL de la variable de entorno o de .env.supabase.
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const raiz = join(fileURLToPath(import.meta.url), '..', '..', '..');
if (!process.env.DATABASE_URL) {
  let url = process.env.SUPABASE_DB_URL;
  const env = join(raiz, '.env.supabase');
  if (!url && existsSync(env)) {
    const l = readFileSync(env, 'utf8').split(/\r?\n/).find((x) => x.startsWith('SUPABASE_DB_URL='));
    if (l) url = l.slice('SUPABASE_DB_URL='.length).trim();
  }
  if (!url) { console.error('Falta SUPABASE_DB_URL (variable o .env.supabase)'); process.exit(1); }
  process.env.DATABASE_URL = url;
}
const { guardarSegmentDims, ejecutarCacheado } = await import('../../api/leads_importer.js');
const { getPool } = await import('../../api/_lib/db.js');

const pasos = [
  ['segment_dims', () => guardarSegmentDims(true)],
  ['stats', () => ejecutarCacheado('stats', {}, {}, true)],
  ['logs', () => ejecutarCacheado('logs', {}, {}, true)],
  ['analytics (todas)', () => ejecutarCacheado('analytics', {}, {}, true)],
  // Es lo que pide la pantalla al abrirse: filtros vacíos y mapa por región.
  ['segmentar (sin filtros)', () => ejecutarCacheado('segmentar', {}, { filtros: JSON.stringify({ nivel_mapa: 'region' }), nivel_mapa: 'region' }, true)],
];
// Pantalla Electoral: lista de encuestas y el resumen de cada una al abrirla (sin cortes ni filtros).
pasos.push(['electoral: lista', () => ejecutarCacheado('encuestas_electorales', { tipo_encuesta: '', lista_eleccion: '', nivel_eleccion: '' }, {}, true)]);
{
  const { query } = await import('../../api/_lib/db.js');
  const ids = (await query("SELECT id FROM c98_get.import_log WHERE tipo = 'electoral' ORDER BY id DESC")).map((r) => Number(r.id));
  for (const id of ids) {
    pasos.push([`electoral: encuesta ${id}`, () => ejecutarCacheado('electoral_resumen', {}, { import_id: String(id), corte: '', filtros: '{}' }, true)]);
  }
}
pasos.push(['temas_pendientes', () => ejecutarCacheado('temas_pendientes', {}, {}, true)]);
for (const [nombre, f] of pasos) {
  const t = Date.now();
  try { await f(); console.log(`${nombre.padEnd(26)} ok  ${((Date.now() - t) / 1000).toFixed(1)} s`); }
  catch (e) { console.log(`${nombre.padEnd(26)} ERROR ${e.message}`); }
}
await getPool().end();
