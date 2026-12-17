// Precalcula los catálogos del constructor de consultas (segment_dims) y los guarda en c98_get.cache_dims.
// Ejecutar después de cada copia de datos a Supabase (copy_datos.py): así la web no tiene que recorrer la
// tabla de leads al abrir «Segmentación». Uso (desde la raíz del repo):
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
const { guardarSegmentDims } = await import('../../api/leads_importer.js');
const { getPool } = await import('../../api/_lib/db.js');
const t = Date.now();
const p = await guardarSegmentDims(true);
console.log(`segment_dims guardado: ${p.total_leads} leads, ${p.preguntas.length} preguntas, ${((Date.now() - t) / 1000).toFixed(1)} s`);
await getPool().end();
