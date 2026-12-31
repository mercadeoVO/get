// Port (solo lectura) de app/leads_importer.php a Postgres/Supabase.
// Acciones portadas: check, stats, analytics, logs, segment_dims, segmentar, segmento_export,
// segmento_preguntas, segmento_respuestas, respuestas_muestra, buscar_respuestas.
// Las demás (importar, editar, borrar…) siguen solo en la versión local con PHP.
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { query, queryOne, getPool, paramBag } from './_lib/db.js';
import { requireUser } from './_lib/auth.js';
import { driveConfigurado, descargar as descargarDrive, listarArbol as listarArbolDrive } from './_lib/drive.js';
import { leerColumna as leerColumnaXlsx, leerHojas as leerHojasXlsx, leerFilas as leerFilasXlsx, esEstructuraEncuesta } from './_lib/xlsx.js';
import { tiposDeColumna, construirLeads, construirDiccionarioNombres, normalizarPregunta } from './_lib/importar.js';
import { normalizeLeadId } from './_lib/importar_norm.js';
import { cargarGeo } from './_lib/importar_geo.js';
import { cargarReferencias, crearImportacion, escribirLote, cerrarImportacion, registrarPreguntasSueltas, marcarElectoral, guardarConteosElectorales, crearCatalogoElectoral } from './_lib/importar_db.js';
import { buildSegmentWhere, SEGMENT_GEO_NIVELES, ORDEN_EDAD, catQuery, ci } from './_lib/segment.js';

const T = 'c98_get';
const G = 'c98_geo';
const N = (rows) => rows.map((r) => ({ val: r.val, cnt: Number(r.cnt) }));

function filtrosDe(body) {
  const b = body || {};
  if (typeof b.filtros === 'string') {
    try { const f = JSON.parse(b.filtros); return f && typeof f === 'object' ? f : {}; } catch { return {}; }
  }
  if (b.filtros && typeof b.filtros === 'object') return b.filtros;
  // segmentar también acepta el JSON de filtros directamente como cuerpo
  return Object.keys(b).length ? b : {};
}

// Ejecuta tareas (funciones que devuelven promesas) de a `n` y devuelve los resultados en orden.
async function enLotes(tareas, n = 2) {
  const out = new Array(tareas.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, tareas.length) }, async () => {
    while (i < tareas.length) { const k = i++; out[k] = await tareas[k](); }
  }));
  return out;
}

// Los catálogos del constructor de consultas (segment_dims) recorren la tabla de leads varias veces: en Supabase
// pueden tardar decenas de segundos. Cambian solo al importar o reclasificar, así que se guardan ya calculados.
// «version» cambia con cada importación o cambio de clasificación; si no coincide, se recalcula y se vuelve a guardar.
const CACHE_DDL = `CREATE TABLE IF NOT EXISTS ${T}.cache_dims (
  clave text PRIMARY KEY, version text NOT NULL, payload jsonb NOT NULL, calculado_en timestamptz NOT NULL DEFAULT now())`;
async function versionDims() {
  const r = await queryOne(`SELECT (SELECT COALESCE(MAX(id),0) FROM ${T}.import_log) AS a,
      (SELECT COUNT(*) FROM ${T}.import_log) AS b,
      (SELECT COUNT(*) FROM ${T}.import_log_leads_preguntas) AS c,
      (SELECT COUNT(*) FROM ${T}.pregunta_tema) AS d,
      (SELECT COUNT(*) FROM ${T}.dim_tema) AS e`);
  return `${r.a}:${r.b}:${r.c}:${r.d}:${r.e}`;
}
// Acciones cuyo resultado solo depende de los datos y de los parámetros: se guardan ya calculadas por
// acción + parámetros, con la misma «version» que segment_dims (cambia al importar o reclasificar).
const CACHEABLES = new Set(['stats', 'logs', 'analytics', 'segmentar', 'segmento_preguntas', 'segmento_respuestas', 'respuestas_muestra',
  'encuestas_electorales', 'electoral_resumen', 'temas_pendientes']);
export async function ejecutarCacheado(accion, q, body, forzar = false) {
  const fn = ACCIONES[accion];
  // La clave no depende de cómo llegue el cuerpo (JSON o formulario): se normaliza a filtros + nivel + pregunta.
  const b = body || {};
  const params = JSON.stringify([accion, Object.fromEntries(Object.entries(q || {}).filter(([k]) => k !== 'action').sort()),
    filtrosDe(b), b.nivel_mapa || '', b.pregunta_id || '', b.import_id || '', b.corte || '']);
  const clave = `${accion}:${createHash('sha1').update(params).digest('hex')}`;
  await query(CACHE_DDL);
  const version = await versionDims();
  if (!forzar) {
    const c = await queryOne(`SELECT payload FROM ${T}.cache_dims WHERE clave = $1 AND version = $2`, [clave, version]);
    if (c) return c.payload;
  }
  const out = await fn({ q: q || {}, body: body || {} });
  if (out && !out.__status && out.ok !== false) {   // no se guardan errores
    await query(`INSERT INTO ${T}.cache_dims (clave, version, payload) VALUES ($1, $2, $3::jsonb)
        ON CONFLICT (clave) DO UPDATE SET version = EXCLUDED.version, payload = EXCLUDED.payload, calculado_en = now()`,
      [clave, version, JSON.stringify(out)]);
  }
  return out;
}

export async function guardarSegmentDims(forzar = false) {
  await query(CACHE_DDL);
  const version = await versionDims();
  if (!forzar) {
    const c = await queryOne(`SELECT payload FROM ${T}.cache_dims WHERE clave = 'segment_dims' AND version = $1`, [version]);
    if (c) return c.payload;
  }
  const payload = await calcularSegmentDims();
  await query(`INSERT INTO ${T}.cache_dims (clave, version, payload) VALUES ('segment_dims', $1, $2::jsonb)
      ON CONFLICT (clave) DO UPDATE SET version = EXCLUDED.version, payload = EXCLUDED.payload, calculado_en = now()`,
    [version, JSON.stringify(payload)]);
  return payload;
}

export async function calcularSegmentDims() {
  const T_ = `${T}.import_log_leads`;
  const cat = (col, order, limit) =>
    catQuery({ col, from: T_, where: `WHERE ${col} IS NOT NULL AND ${col}::text <> ''`, order, limit });
  const defs = {
    sexo: cat('sexo'),
    rango_edad: cat('rango_edad', ORDEN_EDAD),
    estrato: catQuery({ col: 'estrato', from: T_, where: 'WHERE estrato IS NOT NULL', order: 'val ASC' }),
    platform: cat('platform'),
    afiliacion_politica: cat('afiliacion_politica', 'cnt DESC', 'LIMIT 40'),
    nivel_educativo: cat('nivel_educativo', 'cnt DESC', 'LIMIT 40'),
  };
  // Con pocas conexiones y tablas que no caben en memoria, lanzar todo a la vez hace que las consultas se
  // esperen entre sí y agoten el tiempo de conexión: se ejecutan de a 2.
  const [cats, total, imports, regiones, departamentos, preguntas, temas] = await enLotes([
    () => Promise.all(Object.entries(defs).map(async ([k, s]) => [k, N(await query(s))])),
    () => queryOne(`SELECT COUNT(*) AS n FROM ${T_}`),
    () => query(`SELECT il.id, il.archivo, il.importado_en::date AS fecha, COUNT(l.id_lead) AS leads
           FROM ${T}.import_log il LEFT JOIN ${T_} l ON l.import_id = il.id GROUP BY il.id ORDER BY il.id DESC LIMIT 200`),
    () => query(`SELECT id, nombre FROM ${G}.dim_region ORDER BY nombre`),
    () => query(`SELECT id, nombre, id_region FROM ${G}.dim_departamento ORDER BY nombre`),
    () => query(`SELECT * FROM (
             SELECT DISTINCT ON (p.id) p.id, p.pregunta, p.es_electoral, dt.dominio, dt.tema, dt.subtema, dt.codigo,
                    (SELECT COUNT(*) FROM ${T}.import_log_leads_respuestas r WHERE r.pregunta_id = p.id) AS n
             FROM ${T}.import_log_leads_preguntas p
             LEFT JOIN ${T}.pregunta_tema pt ON pt.pregunta_id = p.id
             LEFT JOIN ${T}.dim_tema dt ON dt.id = pt.tema_id
             ORDER BY p.id, dt.codigo) x
           WHERE n > 0 ORDER BY (codigo IS NULL), codigo, n DESC`),
    () => query(`SELECT dt.id, dt.dominio, dt.tema, dt.subtema, dt.codigo, COUNT(DISTINCT r.lead_id) AS n
           FROM ${T}.dim_tema dt
           LEFT JOIN ${T}.pregunta_tema pt ON pt.tema_id = dt.id
           LEFT JOIN ${T}.import_log_leads_respuestas r ON r.pregunta_id = pt.pregunta_id
           GROUP BY dt.id ORDER BY dt.codigo`),
  ]);
  return {
    ok: true, ...Object.fromEntries(cats),
    total_leads: Number(total.n),
    imports: imports.map((r) => ({ id: Number(r.id), archivo: r.archivo, fecha: r.fecha, leads: Number(r.leads) })),
    regiones: regiones.map((r) => ({ id: Number(r.id), nombre: r.nombre })),
    departamentos: departamentos.map((r) => ({ id: r.id, nombre: r.nombre, id_region: Number(r.id_region) })),
    preguntas: preguntas.map((r) => ({
      id: Number(r.id), pregunta: r.pregunta, dominio: r.dominio, tema: r.tema, subtema: r.subtema,
      codigo: r.codigo, es_electoral: Number(r.es_electoral), n: Number(r.n),
    })),
    temas: temas.map((r) => ({
      id: Number(r.id), dominio: r.dominio, tema: r.tema, subtema: r.subtema, codigo: r.codigo, n: Number(r.n),
    })),
  };
}

// ── Pantalla Electoral (port de normBasico / objetivoElectoral / analizarElectoral de leads_importer.php) ──
const ELECTORAL_KW_NORM = ['candidat', 'votar', 'voto', 'votos', 'presiden', 'alcald', 'gobernado', 'concej', 'senado',
  'congres', 'partido pol', 'elecci', 'sufrag', 'confiar', 'intencion', 'aprueba', 'campana pol',
  'precandidat', 'va a ganar', 'uribe', 'uribis', 'petrist', 'abstencion'];
const ELECTORAL_OBJETIVOS = {
  intencion_voto: 'Intención de voto', simpatia_partido: 'Simpatía de partido', conocimiento_candidato: 'Conocimiento de candidato',
  evaluacion_candidato: 'Evaluación de candidato', participacion_electoral: 'Participación electoral', imagen_candidato: 'Imagen de candidato',
};
const normBasico = (s) => String(s ?? '').toLowerCase()
  .replace(/[áéíóúüñ]/g, (c) => ({ á: 'a', é: 'e', í: 'i', ó: 'o', ú: 'u', ü: 'u', ñ: 'n' }[c]))
  .replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
const esElectoralPorKeyword = (preg) => {
  const n = normBasico(preg);
  return ELECTORAL_KW_NORM.some((kw) => new RegExp('(?<![a-z0-9])' + kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).test(n));
};
function objetivoElectoral(n) {
  if (/\b(ha votado|voto en|votaste|participo|abstencion|ira a votar)\b/.test(n)) return 'participacion_electoral';
  if (/\b(conoce|conoces|conocen|conocimiento)\b/.test(n)) return 'conocimiento_candidato';
  if (/\b(imagen|favorable|desfavorable|opinion|percepcion)\b/.test(n)) return 'imagen_candidato';
  if (/\b(aprueba|desaprueba|evalua|califica|gestion|desempeno)\b/.test(n)) return 'evaluacion_candidato';
  if (/\b(partido|simpatia|uribis\w*|petrist\w*)\b/.test(n)) return 'simpatia_partido';
  if (/\b(votaria|votar por|intencion|por quien|voto|va a ganar)\b/.test(n)) return 'intencion_voto';
  return null;
}
function analizarElectoral(catalogo, pregLower) {
  const n = normBasico(pregLower);
  if (n === '') return null;
  let candTxt = null;
  const m = n.match(/\b(?:conoce|conoces|conocen|conocio)\s+a\s+(.+)$/);
  if (m) candTxt = m[1].trim();
  let cand = null;
  for (const c of catalogo) { if (c.norm !== '' && (' ' + n + ' ').includes(' ' + c.norm + ' ')) { cand = c; break; } }
  if (!cand && candTxt) {
    const w = candTxt.split(' ');
    for (const c of catalogo) { const cw = c.norm.split(' '); if (w.every((x) => cw.includes(x))) { cand = c; break; } }
  }
  const porKeyword = esElectoralPorKeyword(pregLower);
  if (!porKeyword && !cand && !candTxt) return null;
  let obj = objetivoElectoral(n);
  if (!obj && candTxt) obj = 'conocimiento_candidato';
  return { objetivo: obj, objetivo_label: obj ? ELECTORAL_OBJETIVOS[obj] : null, candidato: cand, candidato_texto: candTxt };
}

export const ACCIONES = {
  async check() {
    const r = await queryOne(`SELECT COUNT(*) AS n FROM ${G}.dim_municipio`);
    return { ok: true, backend: 'vercel+supabase', modo: 'solo-lectura', c98_geo: `ready:${r.n} municipios` };
  },

  async stats() {
    // total_nuevos: leads que existen hoy (filas_ins es la foto de cada importación y no baja al borrar leads)
    const row = await queryOne(`SELECT (SELECT COUNT(*) FROM ${T}.import_log_leads) AS total_nuevos, COALESCE(SUM(filas_dup),0) AS total_dup,
        COALESCE(SUM(filas_err),0) AS total_err, COUNT(*) AS total_imps FROM ${T}.import_log`);
    const ult = await queryOne(`SELECT archivo, importado_en, filas_ins FROM ${T}.import_log ORDER BY id DESC LIMIT 1`);
    return {
      ok: true, total_nuevos: Number(row.total_nuevos), total_dup: Number(row.total_dup),
      total_err: Number(row.total_err), total_imps: Number(row.total_imps), ultima_imp: ult,
    };
  },

  // Elimina una carga (solo administradores). Las claves foráneas borran en cascada sus leads, respuestas y conteos electorales;
  // los registros que ya venían de otra carga no se tocan. No se puede deshacer.
  async delete_import({ body, req }) {
    const no = soloAdmin(req); if (no) return no;
    if (req.method !== 'POST') return { __status: 405, ok: false, error: 'Usar POST.' };
    const id = Number(body.id);
    if (!Number.isInteger(id) || id <= 0) return { __status: 400, ok: false, error: 'ID de importación inválido.' };
    const leads = Number((await queryOne(`SELECT count(*) AS n FROM ${T}.import_log_leads WHERE import_id = $1`, [id])).n);
    if (!(await query(`DELETE FROM ${T}.import_log WHERE id = $1 RETURNING id`, [id])).length) return { __status: 404, ok: false, error: `La carga #${id} ya no existe.` };
    // El id puede reutilizarse en la siguiente carga: se vacía la caché para que no devuelva datos de la borrada.
    await query(`DELETE FROM ${T}.cache_dims`).catch(() => {});
    await cerrarImportacion(id);   // sin filas propias ya: solo recalcula los pesos de estimación por subregión
    return { ok: true, id, leads };
  },

  async logs() {
    const rows = await query(`SELECT * FROM ${T}.v_import_resumen LIMIT 500`);
    return { ok: true, logs: rows };
  },

  async analytics({ q }) {
    const importId = q.import_id ? parseInt(q.import_id, 10) || null : null;
    const imp = importId ? [importId] : [];
    // Con import_id el filtro usa el parámetro $1; sin él, no hay condición.
    const whereL = importId ? 'WHERE l.import_id = $1' : 'WHERE 1=1';
    const whereAndL = importId ? 'AND l.import_id = $1' : '';
    const whereAnd = importId ? 'AND import_id = $1' : '';
    const where = importId ? 'WHERE import_id = $1' : 'WHERE 1=1';

    const kpi = await queryOne(`
      SELECT COUNT(*) AS total, COUNT(l.nombre) AS c_nombre, COUNT(l.email) AS c_email, COUNT(l.telefono) AS c_telefono,
        COUNT(l.sexo) AS c_sexo, COUNT(l.rango_edad) AS c_rango_edad, COUNT(l.estrato) AS c_estrato,
        COUNT(l.afiliacion_politica) AS c_afiliacion_politica, COUNT(l.nivel_educativo) AS c_nivel_educativo,
        COUNT(l.id_geo) AS c_id_geo, COUNT(dpto.id) AS c_geo_departamento, COUNT(m.id) AS c_municipio,
        COUNT(z.id) AS c_zona, COUNT(c.id) AS c_comuna_localidad, COUNT(b.id) AS c_barrio, COUNT(sr.id) AS c_subregion,
        COUNT(l.platform) AS c_platform, COUNT(NULLIF(l.is_organic,0)) AS c_organic,
        MIN(l.created_time) AS primera_fecha, MAX(l.created_time) AS ultima_fecha
      FROM ${T}.import_log_leads l
      LEFT JOIN ${G}.dim_municipio    m    ON m.id   = LEFT(l.id_geo, 5)  AND l.id_geo IS NOT NULL
      LEFT JOIN ${G}.dim_departamento dpto ON dpto.id = LEFT(l.id_geo, 2) AND l.id_geo IS NOT NULL
      LEFT JOIN ${G}.dim_subregion    sr   ON sr.id  = m.id_subregion
      LEFT JOIN ${G}.dim_zona         z    ON z.id   = LEFT(l.id_geo, 8)  AND CHAR_LENGTH(l.id_geo) >= 8
      LEFT JOIN ${G}.dim_comuna       c    ON c.id   = LEFT(l.id_geo, 11) AND CHAR_LENGTH(l.id_geo) >= 11
      LEFT JOIN ${G}.dim_barrio       b    ON b.id   = l.id_geo           AND CHAR_LENGTH(l.id_geo) = 15
      ${whereL}`, imp);

    const total = Math.max(1, Number(kpi.total));
    const cols = ['nombre', 'email', 'telefono', 'sexo', 'rango_edad', 'estrato', 'afiliacion_politica', 'nivel_educativo',
      'id_geo', 'geo_departamento', 'subregion', 'municipio', 'zona', 'comuna_localidad', 'barrio', 'platform'];
    const cobertura = {};
    for (const col of cols) cobertura[col] = Math.round((Number(kpi[`c_${col}`] || 0) / total) * 1000) / 10;

    const T_ = `${T}.import_log_leads`;
    const cq = (col, extra, order, limit) => catQuery({ col, from: T_, where: `WHERE ${extra} ${whereAnd}`, order, limit });
    const distSql = {
      sexo: cq('sexo', 'sexo IS NOT NULL'),
      rango_edad: cq('rango_edad', 'rango_edad IS NOT NULL', ORDEN_EDAD),
      estrato: cq('estrato', 'estrato IS NOT NULL', 'val ASC'),
      afiliacion_politica: cq('afiliacion_politica', 'afiliacion_politica IS NOT NULL', 'cnt DESC', 'LIMIT 15'),
      nivel_educativo: cq('nivel_educativo', 'nivel_educativo IS NOT NULL', 'cnt DESC', 'LIMIT 12'),
      platform: catQuery({ col: "COALESCE(platform,'desconocido')", from: T_, where, order: 'cnt DESC' }),
    };
    const geoSql = {
      departamento: `SELECT dpto.nombre AS val, COUNT(*) AS cnt FROM ${T_} l
        JOIN ${G}.dim_departamento dpto ON dpto.id = LEFT(l.id_geo, 2)
        WHERE l.id_geo IS NOT NULL ${whereAndL} GROUP BY dpto.id ORDER BY cnt DESC LIMIT 30`,
      subregion: `SELECT CONCAT(sr.nombre, '|||', COALESCE(dpto.nombre,'?')) AS val, COUNT(*) AS cnt FROM ${T_} l
        JOIN ${G}.dim_municipio m ON m.id = LEFT(l.id_geo, 5)
        JOIN ${G}.dim_subregion sr ON sr.id = m.id_subregion
        JOIN ${G}.dim_departamento dpto ON dpto.id = m.id_departamento
        WHERE l.id_geo IS NOT NULL ${whereAndL} GROUP BY sr.id, dpto.id ORDER BY cnt DESC LIMIT 30`,
      municipio: `SELECT CONCAT(m.nombre, '|||', COALESCE(dpto.nombre,'?')) AS val, COUNT(*) AS cnt FROM ${T_} l
        JOIN ${G}.dim_municipio m ON m.id = LEFT(l.id_geo, 5)
        JOIN ${G}.dim_departamento dpto ON dpto.id = m.id_departamento
        WHERE l.id_geo IS NOT NULL ${whereAndL} GROUP BY m.id, dpto.id ORDER BY cnt DESC LIMIT 30`,
      zona: `SELECT CONCAT(z.nombre, '|||', COALESCE(m.nombre,'?')) AS val, COUNT(*) AS cnt FROM ${T_} l
        JOIN ${G}.dim_zona z ON z.id = LEFT(l.id_geo, 8)
        JOIN ${G}.dim_municipio m ON m.id = z.id_municipio
        WHERE CHAR_LENGTH(l.id_geo) >= 8 ${whereAndL} GROUP BY z.id, m.id ORDER BY cnt DESC LIMIT 30`,
      comuna: `SELECT CONCAT(c.nombre, '|||', COALESCE(m.nombre,'?')) AS val, COUNT(*) AS cnt FROM ${T_} l
        JOIN ${G}.dim_comuna c ON c.id = LEFT(l.id_geo, 11)
        JOIN ${G}.dim_zona z ON z.id = c.id_zona
        JOIN ${G}.dim_municipio m ON m.id = z.id_municipio
        WHERE CHAR_LENGTH(l.id_geo) >= 11 ${whereAndL} GROUP BY c.id, m.id ORDER BY cnt DESC LIMIT 30`,
      barrio: `SELECT CONCAT(b.nombre, '|||', CONCAT_WS(' - ', m.nombre, z.nombre, c.nombre)) AS val, COUNT(*) AS cnt FROM ${T_} l
        JOIN ${G}.dim_barrio b ON b.id = l.id_geo
        JOIN ${G}.dim_comuna c ON c.id = b.id_comuna
        JOIN ${G}.dim_zona z ON z.id = c.id_zona
        JOIN ${G}.dim_municipio m ON m.id = z.id_municipio
        WHERE CHAR_LENGTH(l.id_geo) = 15 ${whereAndL} GROUP BY b.id, m.id, z.id, c.id ORDER BY cnt DESC LIMIT 40`,
    };

    const joinLeadTemas = importId ? `JOIN ${T_} l ON l.id_lead = r.lead_id` : '';
    const whereTemas = importId ? 'WHERE l.import_id = $1' : '';
    const leadFilterSub = importId ? `AND r.lead_id IN (SELECT id_lead FROM ${T_} WHERE import_id = $1)` : '';

    const [distRows, geoRows, timeline, porImport, tema, subtema, preguntas] = await Promise.all([
      Promise.all(Object.entries(distSql).map(async ([k, s]) => [k, N(await query(s, imp))])),
      Promise.all(Object.entries(geoSql).map(async ([k, s]) => [k, N(await query(s, imp))])),
      query(`SELECT importado_en::date AS fecha, SUM(filas_ins) AS nuevos, SUM(filas_dup) AS duplicados, COUNT(*) AS importaciones
             FROM ${T}.import_log ${importId ? 'WHERE id = $1' : ''} GROUP BY importado_en::date ORDER BY fecha DESC LIMIT 30`, imp),
      query(`SELECT il.id, il.archivo, il.hoja, il.importado_en::date AS fecha, il.filas_ins AS nuevos, il.filas_dup AS dup,
                    COALESCE(il.tipo,'leads') AS tipo, il.etapa
             FROM ${T}.import_log il ${importId ? 'WHERE il.id = $1' : ''} ORDER BY il.id DESC LIMIT 20`, imp),
      query(`SELECT dt.tema AS val, COUNT(r.id) AS cnt FROM ${T}.dim_tema dt
             JOIN ${T}.pregunta_tema pt ON pt.tema_id = dt.id
             JOIN ${T}.import_log_leads_respuestas r ON r.pregunta_id = pt.pregunta_id
             ${joinLeadTemas} ${whereTemas} GROUP BY dt.tema ORDER BY cnt DESC`, imp),
      query(`SELECT CONCAT(dt.subtema, '|||', dt.tema) AS val, COUNT(r.id) AS cnt FROM ${T}.dim_tema dt
             JOIN ${T}.pregunta_tema pt ON pt.tema_id = dt.id
             JOIN ${T}.import_log_leads_respuestas r ON r.pregunta_id = pt.pregunta_id
             ${joinLeadTemas} ${whereTemas} GROUP BY dt.id ORDER BY cnt DESC`, imp),
      query(`SELECT p.id AS pregunta_id, p.pregunta, dt.tema, dt.subtema, dt.codigo, COUNT(r.id) AS n_respuestas
             FROM ${T}.dim_tema dt
             JOIN ${T}.pregunta_tema pt ON pt.tema_id = dt.id
             JOIN ${T}.import_log_leads_preguntas p ON p.id = pt.pregunta_id
             LEFT JOIN ${T}.import_log_leads_respuestas r ON r.pregunta_id = p.id ${leadFilterSub}
             GROUP BY p.id, dt.id ${importId ? 'HAVING COUNT(r.id) > 0' : ''}
             ORDER BY dt.codigo, n_respuestas DESC`, imp),
    ]);

    return {
      ok: true, total, kpi, cobertura,
      dist: Object.fromEntries(distRows),
      geo: Object.fromEntries(geoRows),
      temas: {
        tema: N(tema), subtema: N(subtema),
        preguntas: preguntas.map((p) => ({ ...p, n_respuestas: Number(p.n_respuestas), pregunta_id: Number(p.pregunta_id) })),
      },
      timeline: timeline.reverse(),
      por_import: porImport,
    };
  },

  async segment_dims() { return await guardarSegmentDims(); },



  // Encuestas del repositorio pendientes de importar (port de fuentePendientes() de app/encuestas_fuente.php).
  // Solo lee la última revisión de Drive hecha en local (tabla import_fuente_hojas, copiada a la nube);
  // importar y revisar el repositorio solo se pueden hacer en local.
  async fuente_pendientes() {
    const FUENTE = 'gdrive';
    const cmp = (a, b) => `${ci(a)} = ${ci(b)}`;
    const rev = await queryOne(`SELECT to_char(MAX(revisado_en), 'YYYY-MM-DD HH24:MI:SS') AS rev FROM ${T}.import_fuente_hojas WHERE fuente = $1`, [FUENTE]);
    const base = { ok: true, fuente: FUENTE, importable: false };
    if (!rev || !rev.rev) return { ...base, revisado_en: null, resumen: null, pendientes: [], errores: [] };

    const hojas = await query(`
      SELECT f.ref, f.ruta, f.archivo, f.hoja, f.filas, f.modificado,
        EXISTS(SELECT 1 FROM ${T}.import_log il WHERE ${cmp('il.archivo', 'f.archivo')} AND ${cmp('il.hoja', 'f.hoja')}) AS importada,
        (SELECT EXTRACT(EPOCH FROM (MAX(il.importado_en) AT TIME ZONE 'America/Bogota'))::bigint FROM ${T}.import_log il
          WHERE ${cmp('il.archivo', 'f.archivo')} AND ${cmp('il.hoja', 'f.hoja')}) AS ult_carga,
        (SELECT il.filas_proc FROM ${T}.import_log il
          WHERE ${cmp('il.archivo', 'f.archivo')} AND ${cmp('il.hoja', 'f.hoja')} ORDER BY il.id DESC LIMIT 1) AS filas_ult
      FROM ${T}.import_fuente_hojas f
      WHERE f.es_encuesta = 1 AND f.fuente = $1
      ORDER BY f.modificado DESC, f.archivo, f.hoja`, [FUENTE]);

    // Copias del mismo archivo en otras carpetas cuentan como una sola (la más reciente) con su número de copias.
    const unicas = new Map();
    for (const h of hojas) {
      const k = `${String(h.archivo).toLowerCase()}\0${String(h.hoja).toLowerCase()}`;
      if (unicas.has(k)) { unicas.get(k).copias++; continue; }
      unicas.set(k, { ...h, copias: 1 });
    }
    const pend = []; let imp = 0, vacias = 0, cambiadas = 0;
    for (const h of unicas.values()) {
      const filas = Number(h.filas), modificado = Number(h.modificado);
      if (h.importada) {
        // Ya cargada, pero modificada después de la última carga y con más filas que las procesadas entonces.
        const filasUlt = h.filas_ult === null ? null : Number(h.filas_ult);
        if (modificado > Number(h.ult_carga) + 60 && filas > 1 && (filasUlt === null || filas - 1 > filasUlt)) {
          cambiadas++;
          pend.push({ ref: h.ref, archivo: h.archivo, ruta: h.ruta, hoja: h.hoja, filas: filas - 1, modificado, copias: h.copias,
            cambiada: true, ult_carga: Number(h.ult_carga), filas_ult: filasUlt });
          continue;
        }
        imp++; continue;
      }
      if (filas <= 1) { vacias++; continue; }
      pend.push({ ref: h.ref, archivo: h.archivo, ruta: h.ruta, hoja: h.hoja, filas: filas - 1, modificado, copias: h.copias });
    }
    const errores = await query(`SELECT ruta, archivo, error FROM ${T}.import_fuente_hojas WHERE error IS NOT NULL AND fuente = $1 ORDER BY ruta`, [FUENTE]);
    return {
      ...base, revisado_en: rev.rev, raiz: null,
      resumen: { hojas_encuesta: unicas.size, importadas: imp, pendientes: pend.length, cambiadas,
        archivos_pendientes: new Set(pend.map((p) => p.ruta)).size, vacias, ilegibles: errores.length },
      pendientes: pend, errores,
    };
  },




  // ── Importar desde la web (fase 3): solo administradores. Lee la hoja de Drive y la escribe en Supabase por lotes. ──
  // Municipios para elegir el «municipio por defecto» de la hoja.
  // Columnas y primeras filas de una hoja, para el paso «Columnas» del asistente (equivale a 'preview' del PHP).
  async importar_columnas({ body, req }) {
    const no = soloAdmin(req); if (no) return no;
    let { encabezados, filas } = body;
    if (body.ref) {
      if (!driveConfigurado()) return { __status: 503, ok: false, error: 'Drive no está configurado en la web.' };
      ({ encabezados, filas } = await leerFilasXlsx((await descargarCacheado(body.ref)).buffer, body.hoja, 0, 20));
    }
    if (!Array.isArray(encabezados) || !encabezados.length) return { __status: 400, ok: false, error: 'La hoja está vacía.' };
    const tipos = tiposDeColumna(encabezados);
    const columns = encabezados.map((h, i) => { const t = h !== null && String(h).trim() !== '' ? String(h) : null; return { index: i, header: t, type: tipos[i] ?? '__skip', auto: true }; });
    return { ok: true, columns, preview: (filas || []).slice(0, 20) };
  },

  // Cuántos de estos ids de lead ya están guardados (archivo subido; las hojas de Drive usan hoja_nuevos_drive).
  async contar_ids({ body, req }) {
    const no = soloAdmin(req); if (no) return no;
    const lista = [...new Set((body.ids || []).map((v) => normalizeLeadId(v)).filter(Boolean))];
    let existentes = 0;
    for (let i = 0; i < lista.length; i += 20000) existentes += Number((await queryOne(`SELECT COUNT(*) AS n FROM ${T}.import_log_leads WHERE id = ANY($1::text[])`, [lista.slice(i, i + 20000)])).n);
    return { ok: true, con_id: lista.length, existentes, nuevos: lista.length - existentes };
  },

  // ── Paso «Electoral» del asistente (port de get_dims, add_candidato y add_partido) ──
  async get_dims() {
    const [cand, tipos, porTipo, partidos] = await Promise.all([
      query(`SELECT c.id_candidato AS id, c.nombre_completo AS nombre, c.id_partido AS partido_id, p.nombre_partido AS partido, p.sigla
             FROM ${T}.dim_candidato c LEFT JOIN ${T}.dim_partido p ON p.id_partido = c.id_partido ORDER BY c.nombre_completo`),
      query(`SELECT DISTINCT tipo_eleccion AS tipo, anio_eleccion AS anio FROM ${T}.dim_candidatura WHERE COALESCE(tipo_eleccion,'') <> '' ORDER BY 2 DESC, 1`),
      query(`SELECT tipo_eleccion AS tipo, id_candidato AS id FROM ${T}.dim_candidatura WHERE tipo_eleccion IS NOT NULL ORDER BY 1`),
      query(`SELECT id_partido AS id, nombre_partido AS nombre FROM ${T}.dim_partido WHERE activo = 1 ORDER BY nombre_partido`),
    ]);
    const candidatos_por_tipo = {};
    for (const r of porTipo) (candidatos_por_tipo[r.tipo] ||= []).push(Number(r.id));
    return { ok: true, dims: { dim_candidato: cand, tipos_eleccion: tipos, candidatos_por_tipo, dim_partido: partidos } };
  },

  async add_candidato({ body, req }) {
    const no = soloAdmin(req); if (no) return no;
    const nombre = String(body.nombre || '').trim();
    if (req.method !== 'POST' || !nombre) return { __status: 400, ok: false, error: 'Nombre requerido.' };
    const r = await crearCatalogoElectoral('candidato', { nombre, idPartido: Number(body.id_partido) || null, espectro: String(body.espectro || '') || null,
      tipo: String(body.tipo_eleccion || '').toUpperCase() || null, anio: Number(body.anio_eleccion) || null, vuelta: Number(body.vuelta) || 1 });
    _refs = null;
    return { ok: true, ...r };
  },

  async add_partido({ body, req }) {
    const no = soloAdmin(req); if (no) return no;
    const nombre = String(body.nombre || '').trim();
    if (req.method !== 'POST' || !nombre) return { __status: 400, ok: false, error: 'Nombre del partido requerido.' };
    return { ok: true, ...(await crearCatalogoElectoral('partido', { nombre, sigla: String(body.sigla || '').trim() || null })) };
  },

  // ── Paso «Temas» del asistente (port de registrar_preguntas, temas_guardar, pregunta_electoral_set y pregunta_editar) ──
  async registrar_preguntas({ body, req }) {
    const no = soloAdmin(req); if (no) return no;
    const headers = [...new Set((typeof body.headers === 'string' ? JSON.parse(body.headers) : body.headers || []).map(String).filter(Boolean))];
    const claves = headers.map((h) => normalizarPregunta(h));
    const { preguntas: ids } = await registrarPreguntasSueltas([...new Set(claves)], await referencias());
    const lista = [...new Set(ids.values())];
    const [catalogo, filas, temas, candidatos] = await Promise.all([
      query(`SELECT id, dominio, tema, subtema, codigo FROM ${T}.dim_tema ORDER BY codigo`),
      query(`SELECT id, pregunta, es_electoral FROM ${T}.import_log_leads_preguntas WHERE id = ANY($1::int[])`, [lista]),
      query(`SELECT pt.pregunta_id, dt.id AS tema_id, dt.codigo, dt.tema, dt.subtema, pt.pendiente_revision FROM ${T}.pregunta_tema pt
             JOIN ${T}.dim_tema dt ON dt.id = pt.tema_id WHERE pt.pregunta_id = ANY($1::int[])`, [lista]),
      query(`SELECT id_candidato, nombre_completo FROM ${T}.dim_candidato`),
    ]);
    const cat = candidatos.map((c) => ({ id_candidato: c.id_candidato, nombre: c.nombre_completo, norm: normBasico(c.nombre_completo || '') }));
    const porId = new Map(filas.map((f) => [f.id, f]));
    const preguntas = headers.map((header, i) => {
      const f = porId.get(ids.get(claves[i])); if (!f) return null;
      const electoral = analizarElectoral(cat, claves[i].toLowerCase());
      return { header, pregunta_id: f.id, pregunta: f.pregunta, clave: claves[i], es_electoral: Number(f.es_electoral) || 0, electoral,
        sugerida_electoral: !Number(f.es_electoral) && electoral ? 1 : 0, temas: temas.filter((t) => t.pregunta_id === f.id) };
    }).filter(Boolean);
    return { ok: true, preguntas, catalogo };
  },

  async temas_guardar({ body, req }) {
    const no = soloAdmin(req); if (no) return no;
    const id = Number(body.pregunta_id), temas = [...new Set(String(body.tema_ids || '').split(',').map(Number).filter(Boolean))];
    if (!id || req.method !== 'POST') return { __status: 400, ok: false, error: 'Falta pregunta_id.' };
    const cli = await getPool().connect();
    try {
      await cli.query('BEGIN'); await cli.query('SELECT pg_advisory_xact_lock(7002)');   // mismo bloqueo que los lotes
      await cli.query(`DELETE FROM ${T}.pregunta_tema WHERE pregunta_id = $1`, [id]);
      await cli.query(`INSERT INTO ${T}.pregunta_tema (id, pregunta_id, tema_id, origen, pendiente_revision, creado_en)
        SELECT (SELECT COALESCE(MAX(id),0) FROM ${T}.pregunta_tema) + x.n, $1, x.t, 'manual', 0, now() FROM unnest($2::int[]) WITH ORDINALITY AS x(t, n)`, [id, temas]);
      await cli.query('COMMIT');
    } catch (e) { await cli.query('ROLLBACK').catch(() => {}); throw e; } finally { cli.release(); }
    await query(`DELETE FROM ${T}.cache_dims`).catch(() => {});
    return { ok: true, pregunta_id: id, tema_ids: temas };
  },

  async pregunta_electoral_set({ body, req }) {
    const no = soloAdmin(req); if (no) return no;
    const id = Number(body.pregunta_id), val = Number(body.es_electoral) ? 1 : 0;
    if (!id || req.method !== 'POST') return { __status: 400, ok: false, error: 'Falta pregunta_id.' };
    await query(`UPDATE ${T}.import_log_leads_preguntas SET es_electoral = $2 WHERE id = $1`, [id, val]);
    await query(`DELETE FROM ${T}.cache_dims`).catch(() => {});
    return { ok: true, pregunta_id: id, es_electoral: val };
  },

  // El texto anterior queda como alias: las próximas importaciones con ese encabezado caen en la misma pregunta.
  async pregunta_editar({ body, req }) {
    const no = soloAdmin(req); if (no) return no;
    const id = Number(body.pregunta_id), texto = String(body.pregunta || '').trim();
    if (!id || !texto || texto.length > 500 || req.method !== 'POST') return { __status: 400, ok: false, error: 'Texto de pregunta no válido.' };
    const otra = await queryOne(`SELECT 1 AS n FROM ${T}.import_log_leads_preguntas WHERE pregunta = $1 AND id <> $2
      UNION SELECT 1 FROM ${T}.import_log_leads_preguntas_alias WHERE alias = $1 AND pregunta_id <> $2 LIMIT 1`, [texto, id]);
    if (otra) return { __status: 409, ok: false, error: 'Ese texto ya lo usa (o lo usó) otra pregunta.' };
    const ant = await queryOne(`SELECT pregunta FROM ${T}.import_log_leads_preguntas WHERE id = $1`, [id]);
    if (!ant) return { __status: 404, ok: false, error: 'La pregunta no existe.' };
    await query(`DELETE FROM ${T}.import_log_leads_preguntas_alias WHERE alias = $1 OR alias = $2`, [texto, ant.pregunta]);
    if (ant.pregunta !== texto) await query(`INSERT INTO ${T}.import_log_leads_preguntas_alias (alias, pregunta_id, creado_en) VALUES ($1, $2, now())`, [ant.pregunta, id]);
    await query(`UPDATE ${T}.import_log_leads_preguntas SET pregunta = $2 WHERE id = $1`, [id, texto]);
    await query(`DELETE FROM ${T}.cache_dims`).catch(() => {});
    return { ok: true, pregunta_id: id, pregunta: texto };
  },

  // Valores distintos por pregunta de una hoja de Drive (los de un archivo subido los cuenta el navegador).
  async importar_valores({ body, req }) {
    const no = soloAdmin(req); if (no) return no;
    const { encabezados, filas } = await leerFilasXlsx((await descargarCacheado(body.ref)).buffer, body.hoja);
    return { ok: true, preguntas: contarValores(encabezados, filas, body.headers || [], normalizarPregunta) };
  },

  async geo_municipios() {
    const g = await cargarGeo();
    return { ok: true, municipios: g.mun.map((m) => ({ id: m.id, nombre: m.nombre, departamento: g.depPorId.get(m.id_departamento)?.nombre || '' })) };
  },

  // Vista previa: lee una muestra, propone la configuración que mejor reproduce la carga anterior de la misma hoja
  // y cuenta cuántos registros serían nuevos y cuántos quedarían con municipio.
  async importar_preview({ body, req }) {
    const no = soloAdmin(req); if (no) return no;
    const { ref, hoja, archivo } = body;
    if (!ref || !hoja) return { __status: 400, ok: false, error: 'Falta ref u hoja.' };
    if (!driveConfigurado()) return { __status: 503, ok: false, error: 'Drive no está configurado en la web.' };
    const { buffer } = await descargarCacheado(ref);
    const { encabezados, filas } = await leerFilasXlsx(buffer, hoja, 0, 3000);
    return previewDesdeFilas({ encabezados, filas, archivo, hoja });
  },

  // Cuenta resultados con una configuración dada (sin escribir). Sirve para ver el efecto de cambiar el municipio por defecto.
  async importar_probar({ body, req }) {
    const no = soloAdmin(req); if (no) return no;
    const { ref, hoja, config } = body;
    const { buffer } = await descargarCacheado(ref);
    const { encabezados, filas } = await leerFilasXlsx(buffer, hoja, 0, 3000);
    return previewDesdeFilas({ encabezados, filas, hoja, config });
  },

  // Importa un lote de filas [desde, desde+tam). El navegador repite hasta que hay_mas = false.
  async importar_lote({ body, req }) {
    const no = soloAdmin(req); if (no) return no;
    const { ref, hoja, archivo, tam = 2500 } = body;
    if (!ref || !hoja || !archivo) return { __status: 400, ok: false, error: 'Falta ref, hoja o archivo.' };
    if (!driveConfigurado()) return { __status: 503, ok: false, error: 'Drive no está configurado en la web.' };
    const desde = Number(body.desde || 0);
    const { buffer } = await descargarCacheado(ref);
    const { encabezados, filas, hayMas } = await leerFilasXlsx(buffer, hoja, desde, Math.min(Math.max(Number(tam) || 2500, 200), 6000));
    return loteDesdeFilas({ ...body, encabezados, filas, hayMas, desde, urlArchivo: `https://drive.google.com/file/d/${ref}/view` });
  },

  // Archivo subido desde el navegador: el navegador lee el Excel y envía solo las filas (comprimidas, < 4 MB por llamada).
  async importar_muestra({ body, req }) {
    const no = soloAdmin(req); if (no) return no;
    if (!Array.isArray(body.encabezados) || !Array.isArray(body.filas)) return { __status: 400, ok: false, error: 'Faltan encabezados o filas.' };
    return previewDesdeFilas({ encabezados: body.encabezados, filas: body.filas, archivo: body.archivo, hoja: body.hoja, config: body.config });
  },
  async importar_filas({ body, req }) {
    const no = soloAdmin(req); if (no) return no;
    if (!body.archivo || !body.hoja || !Array.isArray(body.encabezados) || !Array.isArray(body.filas)) return { __status: 400, ok: false, error: 'Faltan datos del lote.' };
    return loteDesdeFilas({ ...body, hayMas: Boolean(body.hay_mas), desde: Number(body.desde || 0), urlArchivo: null });
  },

  // Revisa el repositorio de Drive desde la web y actualiza import_fuente_hojas (port de fuenteEscanear).
  // Cada llamada procesa los archivos nuevos o modificados que quepan en el presupuesto de tiempo y responde
  // { listo:false, restantes } mientras falten; el navegador repite hasta { listo:true } (con la lista de pendientes).
  async fuente_revisar() {
    if (!driveConfigurado()) return { __status: 503, ok: false, error: 'Drive no está configurado en la web (falta GOOGLE_SERVICE_ACCOUNT_JSON en Vercel).' };
    const FUENTE = 'gdrive', PRESUPUESTO_MS = 35_000, MAX_BYTES = 120 * 1024 * 1024;
    const t0 = Date.now();
    const arbol = await listarArbolDrive(['xlsx', 'xlsm', 'gsheet']);
    const previos = new Map();
    for (const r of await query(`SELECT ref, MAX(modificado) AS modificado, MAX(tamano) AS tamano, BOOL_OR(error IS NOT NULL) AS con_error
                                 FROM ${T}.import_fuente_hojas WHERE fuente = $1 GROUP BY ref`, [FUENTE])) previos.set(r.ref, r);
    const cambiados = arbol.filter((a) => {
      const p = previos.get(a.ref);
      return !(p && Number(p.modificado) === a.modificado && Number(p.tamano) === a.tamano && !p.con_error);
    });
    let hechos = 0, conError = 0;
    for (const a of cambiados) {
      if (Date.now() - t0 > PRESUPUESTO_MS) break;
      let hojas = []; let error = null;
      try {
        if (a.tamano > MAX_BYTES) throw new Error(`Pesa más de ${MAX_BYTES / 1048576} MB; revísalo desde la versión local.`);
        const { buffer } = await descargarDrive(a.ref);
        hojas = (await leerHojasXlsx(buffer)).map((h) => ({ ...h, es: esEstructuraEncuesta(h.encabezado) ? 1 : 0 }));
      } catch (e) { error = String(e.message || e).slice(0, 480); conError++; }
      const cli = await getPool().connect();
      try {
        await cli.query('BEGIN');
        await cli.query('SELECT pg_advisory_xact_lock(7001)');   // ids de la tabla se calculan con MAX(id)+1
        await cli.query(`DELETE FROM ${T}.import_fuente_hojas WHERE ref = $1`, [a.ref]);
        const filas = error ? [{ hoja: '', filas: 0, cols: 0, es: 0 }] : hojas;
        for (const h of filas) {
          await cli.query(`INSERT INTO ${T}.import_fuente_hojas (id, ref, ruta, archivo, hoja, filas, cols, es_encuesta, modificado, tamano, error, fuente, revisado_en)
                           VALUES ((SELECT COALESCE(MAX(id), 0) + 1 FROM ${T}.import_fuente_hojas), $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11, now() AT TIME ZONE 'America/Bogota')`,
            [a.ref, a.ruta, a.archivo, h.hoja, h.filas, h.cols, h.es, a.modificado, a.tamano, error, FUENTE]);
        }
        await cli.query('COMMIT');
      } catch (e) { await cli.query('ROLLBACK').catch(() => {}); throw e; } finally { cli.release(); }
      hechos++;
    }
    const restantes = cambiados.length - hechos;
    if (restantes > 0) return { ok: true, listo: false, restantes, procesados: hechos, con_error: conError, total_archivos: arbol.length };
    // Terminó: se quitan los archivos que ya no están en Drive y se marca la hora de la revisión.
    if (arbol.length) {
      await query(`DELETE FROM ${T}.import_fuente_hojas WHERE fuente = $1 AND NOT (ref = ANY($2::text[]))`, [FUENTE, arbol.map((a) => a.ref)]);
    }
    await query(`UPDATE ${T}.import_fuente_hojas SET revisado_en = now() AT TIME ZONE 'America/Bogota' WHERE fuente = $1`, [FUENTE]);
    const lista = await ACCIONES.fuente_pendientes();
    return { ...lista, listo: true, scan: { total: arbol.length, procesados: hechos, con_error: conError, sin_cambios: arbol.length - cambiados.length } };
  },

  // Cuenta los registros NUEVOS de una hoja del repositorio de Drive frente a Supabase (port de 'hoja_nuevos').
  // Descarga el archivo con la cuenta de servicio, lee la columna del id del lead y compara con import_log_leads.
  async hoja_nuevos_drive({ body, q }) {
    const ref = String(body.ref ?? q.ref ?? '').trim();
    const hoja = String(body.hoja ?? q.hoja ?? '');
    if (!ref || hoja === '') return { __status: 400, ok: false, error: 'Falta ref o hoja.' };
    if (!driveConfigurado()) return { __status: 503, ok: false, error: 'Drive no está configurado en la web (falta GOOGLE_SERVICE_ACCOUNT_JSON en Vercel).' };
    const { buffer } = await descargarDrive(ref);
    const normCol = (h) => String(h ?? '').toLowerCase().replace(/[áàâ]/g, 'a').replace(/[éèê]/g, 'e').replace(/[íìî]/g, 'i')
      .replace(/[óòô]/g, 'o').replace(/[úùûü]/g, 'u').replace(/ñ/g, 'n').replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
    const { filas, valores } = await leerColumnaXlsx(buffer, hoja, (enc) => {
      const i = enc.findIndex((h) => { const n = normCol(h); return n === 'id' || n === 'lead id' || n.includes('lead id'); });
      return i >= 0 ? i : 0;   // sin columna de id reconocible: la primera, igual que el importador local
    });
    const ids = new Set(); let sinId = 0;
    for (const v of valores) {
      let id = v === null ? '' : String(v).trim();
      if (id === '' || id === '0') { sinId++; continue; }
      id = id.replace(/^[a-z]+:/i, '').replace(/\.0+$/, '').trim().slice(0, 64);
      if (id === '') { sinId++; continue; }
      ids.add(id);
    }
    const lista = [...ids];
    let existentes = 0;
    for (let i = 0; i < lista.length; i += 20000) {
      const r = await queryOne(`SELECT COUNT(*) AS n FROM ${T}.import_log_leads WHERE id = ANY($1::text[])`, [lista.slice(i, i + 20000)]);
      existentes += Number(r.n);
    }
    return { ok: true, filas, con_id: lista.length, existentes, nuevos: lista.length - existentes, sin_id: sinId };
  },

  // Cola de revisión de la taxonomía tema/subtema (port de 'temas_pendientes' de leads_importer.php).
  async temas_pendientes() {
    const [catalogo, sugeridas, sinTema] = await Promise.all([
      query(`SELECT id, dominio, tema, subtema, codigo, keywords FROM ${T}.dim_tema ORDER BY codigo`),
      query(`SELECT p.id AS pregunta_id, p.pregunta, pt.tema_id, dt.codigo, dt.tema, dt.subtema
             FROM ${T}.pregunta_tema pt JOIN ${T}.import_log_leads_preguntas p ON p.id = pt.pregunta_id
             JOIN ${T}.dim_tema dt ON dt.id = pt.tema_id WHERE pt.pendiente_revision = 1 ORDER BY p.id`),
      query(`SELECT p.id, p.pregunta FROM ${T}.import_log_leads_preguntas p
             WHERE p.es_electoral = 0 AND NOT EXISTS (SELECT 1 FROM ${T}.pregunta_tema pt WHERE pt.pregunta_id = p.id) ORDER BY p.id`),
    ]);
    const STOP = new Set(['que','de','la','el','los','las','un','una','unos','unas','y','o','a','en','su','sus','se','le','les','es','son',
      'del','al','con','por','para','usted','ha','como','qué','cuál','cuáles','cómo','tan','más','muy','este','esta','estos','estas',
      'lo','si','no','ya','me','te','nos','sobre','entre','sin']);
    const tokenizar = (t) => [...new Set(String(t).toLowerCase().match(/[a-záéíóúñ]{3,}/g) || [])].filter((x) => !STOP.has(x));
    const cat = catalogo.map((t) => {
      let kw = []; try { kw = JSON.parse(t.keywords || '[]') || []; } catch { /* sin keywords */ }
      return { id: Number(t.id), codigo: t.codigo, tema: t.tema, subtema: t.subtema, tokens: tokenizar(`${t.tema} ${t.subtema} ${kw.join(' ')}`) };
    });
    const debiles = (preg) => {
      const tp = tokenizar(preg.toLowerCase());
      if (!tp.length) return [];
      const out = [];
      for (const t of cat) {
        if (!t.tokens.length) continue;
        const comunes = tp.filter((x) => t.tokens.includes(x));
        if (!comunes.length) continue;
        const score = comunes.length / new Set([...tp, ...t.tokens]).size;
        out.push({ tema_id: t.id, codigo: t.codigo, tema: t.tema, subtema: t.subtema, score: Math.round(score * 1000) / 1000 });
      }
      return out.sort((a, b) => b.score - a.score).slice(0, 3);
    };
    return {
      ok: true,
      catalogo: catalogo.map(({ keywords, ...r }) => ({ ...r, id: Number(r.id) })),
      sugeridas: sugeridas.map((r) => ({ ...r, pregunta_id: Number(r.pregunta_id), tema_id: Number(r.tema_id) })),
      sin_tema: sinTema.map((r) => ({ id: Number(r.id), pregunta: r.pregunta, sugerencias_debiles: debiles(r.pregunta) })),
    };
  },

  // Encuestas electorales importadas + opciones de los selectores de la pantalla Electoral.
  async encuestas_electorales({ q }) {
    const bag = paramBag();
    let where = "WHERE tipo = 'electoral'";
    for (const f of ['tipo_encuesta', 'lista_eleccion', 'nivel_eleccion']) {
      const v = String(q[f] ?? '').trim();
      if (v === '__sin__') where += ` AND ${f} IS NULL`;
      else if (v !== '' && f === 'tipo_encuesta') where += ` AND ${bag.add(v)} = ANY(string_to_array(tipo_encuesta, ','))`;
      else if (v !== '') where += ` AND ${f} = ${bag.add(v)}`;
    }
    const [encuestas, listas] = await Promise.all([
      query(`SELECT id, archivo, hoja, importado_en, filas_ins, tipo_encuesta, lista_eleccion, nivel_eleccion
             FROM ${T}.import_log ${where} ORDER BY id DESC`, bag.params),
      query(`SELECT DISTINCT tipo_eleccion FROM ${T}.dim_participacion ORDER BY tipo_eleccion`),
    ]);
    return {
      ok: true,
      encuestas: encuestas.map((r) => ({ ...r, id: Number(r.id), filas_ins: Number(r.filas_ins) })),
      opciones: {
        tipos: [
          { v: 'intencion_voto', l: 'Intención de voto' }, { v: 'imagen', l: 'Imagen / Reputación' },
          { v: 'conocimiento', l: 'Conocimiento de candidatos' }, { v: 'evaluacion', l: 'Evaluación de gestión' },
          { v: 'exit_poll', l: 'Exit poll' }, { v: 'omnibus', l: 'Omnibus / General' },
        ],
        listas: listas.map((r) => r.tipo_eleccion).map((l) => ({ v: l, l: l === 'CAMARA' ? 'Cámara' : l.charAt(0).toUpperCase() + l.slice(1).toLowerCase() })),
        niveles: [
          { v: 'nacional', l: 'Nacional' }, { v: 'departamental', l: 'Departamental' },
          { v: 'municipal', l: 'Municipal' }, { v: 'local', l: 'Local' },
        ],
      },
    };
  },

  // Resumen de UNA encuesta electoral: ficha, cobertura y, por pregunta electoral, la distribución de respuestas
  // (opcionalmente cortada por sexo / rango_edad / estrato / periodo y filtrada por segmento y ubicación).
  async electoral_resumen({ q, body }) {
    const importId = parseInt(body.import_id ?? q.import_id, 10) || 0;
    if (importId <= 0) return { __status: 400, ok: false, error: 'import_id requerido.' };
    const filtros = { ...filtrosDe(body), import_ids: [importId] };
    const corteReq = String(body.corte ?? q.corte ?? '');
    const corte = ['sexo', 'rango_edad', 'estrato', 'periodo'].includes(corteReq) ? corteReq : null;

    const ficha = await queryOne(`SELECT id, archivo, hoja, importado_en, filas_ins, tipo_encuesta, lista_eleccion, nivel_eleccion
                                  FROM ${T}.import_log WHERE id = $1`, [importId]);
    if (!ficha) return { __status: 404, ok: false, error: 'Encuesta no encontrada.' };

    const { where, params } = buildSegmentWhere(filtros);
    const fPer = { ...filtros }; delete fPer.periodo_desde; delete fPer.periodo_hasta;
    const per = buildSegmentWhere(fPer);
    const grp = corte === 'periodo' ? `COALESCE(to_char(l.fecha_ref, 'YYYY-MM-DD'), 'Sin dato')`
      : corte ? `COALESCE(NULLIF(l."${corte}"::text, ''), 'Sin dato')` : `''::text`;

    const [tot, periodos, datos, catalogo] = await Promise.all([
      queryOne(`SELECT COUNT(*) AS total, COUNT(DISTINCT LEFT(l.id_geo,2)) AS dptos, COUNT(DISTINCT LEFT(l.id_geo,5)) AS munis
                FROM ${T}.import_log_leads l ${where}`, params),
      query(`SELECT l.fecha_ref AS fecha, COUNT(*) AS n FROM ${T}.import_log_leads l ${per.where}
             GROUP BY l.fecha_ref ORDER BY l.fecha_ref`, per.params),
      query(`SELECT pregunta_id, grupo, mode() WITHIN GROUP (ORDER BY respuesta) AS respuesta, COUNT(*) AS n
             FROM (SELECT r.pregunta_id, ${grp} AS grupo, r.respuesta
                   FROM ${T}.import_log_leads l JOIN ${T}.import_log_leads_respuestas r ON r.lead_id = l.id_lead ${where}) s
             GROUP BY pregunta_id, grupo, ${ci('respuesta')}`, params),
      query(`SELECT id_candidato, nombre_completo FROM ${T}.dim_candidato`),
    ]);
    const cat = catalogo.map((r) => ({ id: Number(r.id_candidato), nombre: r.nombre_completo, norm: normBasico(r.nombre_completo) }));

    const porPregunta = {};
    for (const r of datos) (porPregunta[Number(r.pregunta_id)] ||= []).push({ grupo: r.grupo, respuesta: String(r.respuesta ?? ''), n: Number(r.n) });

    const preguntas = [];
    const ids = Object.keys(porPregunta).map(Number);
    if (ids.length) {
      const rows = await query(`SELECT id, pregunta, es_electoral FROM ${T}.import_log_leads_preguntas WHERE id = ANY($1::int[]) ORDER BY id`, [ids]);
      for (const p of rows) {
        const low = String(p.pregunta).toLowerCase();
        const n = normBasico(low);
        const an = analizarElectoral(cat, low);
        const obj = (an && an.objetivo) || objetivoElectoral(n);
        let tipo = { intencion_voto: 'voto', simpatia_partido: 'voto', participacion_electoral: 'voto',
          imagen_candidato: 'imagen', evaluacion_candidato: 'imagen', conocimiento_candidato: 'conocimiento' }[obj] || null;
        if (!tipo && Number(p.es_electoral) === 1) tipo = 'voto';
        if (!tipo) continue;
        let persona = null;
        if (tipo !== 'voto') {
          const m = String(p.pregunta).match(/(?:imagen[^?]*?\bde|conoce a|conoces a|opini[oó]n sobre|sobre)\s+(.+?)\s*\??\s*$/iu);
          if (m) persona = m[1].trim();
        }
        preguntas.push({ pregunta_id: Number(p.id), pregunta: p.pregunta, tipo, persona, datos: porPregunta[Number(p.id)] });
      }
    }
    return {
      ok: true, ficha: { ...ficha, id: Number(ficha.id), filas_ins: Number(ficha.filas_ins) }, total: Number(tot.total),
      cobertura: { departamentos: Number(tot.dptos), municipios: Number(tot.munis) },
      corte, periodos: periodos.map((r) => ({ fecha: r.fecha, n: Number(r.n) })), preguntas,
    };
  },


  async segmentar({ body }) {
    const filtros = filtrosDe(body);
    let nivelMapa = (body && body.nivel_mapa) || filtros.nivel_mapa || 'departamento';
    if (!SEGMENT_GEO_NIVELES.includes(nivelMapa)) nivelMapa = 'departamento';
    const { where, params } = buildSegmentWhere(filtros);
    const L = `${T}.import_log_leads l`;

    const distDefs = {
      sexo: ['sexo'],
      rango_edad: ['rango_edad', ORDEN_EDAD],
      estrato: ['estrato', 'val ASC'],
      afiliacion_politica: ['afiliacion_politica', 'cnt DESC', 'LIMIT 15'],
      nivel_educativo: ['nivel_educativo', 'cnt DESC', 'LIMIT 12'],
      platform: ['platform'],
    };
    const geoAgg = {
      region: `SELECT dpto.id_region AS geo_id, MAX(reg.nombre) AS nombre, COUNT(*) AS cnt FROM ${L}
               JOIN ${G}.dim_departamento dpto ON dpto.id = LEFT(l.id_geo,2)
               JOIN ${G}.dim_region reg ON reg.id = dpto.id_region
               ${where} AND l.id_geo IS NOT NULL AND dpto.id_region IS NOT NULL GROUP BY dpto.id_region`,
      departamento: `SELECT dpto.id AS geo_id, MAX(dpto.nombre) AS nombre, COUNT(*) AS cnt FROM ${L}
               JOIN ${G}.dim_departamento dpto ON dpto.id = LEFT(l.id_geo,2)
               ${where} AND l.id_geo IS NOT NULL GROUP BY dpto.id`,
      subregion: `SELECT sr.id AS geo_id, MAX(sr.nombre) AS nombre, COUNT(*) AS cnt FROM ${L}
               JOIN ${G}.dim_municipio m ON m.id = LEFT(l.id_geo,5)
               JOIN ${G}.dim_subregion sr ON sr.id = m.id_subregion
               ${where} AND l.id_geo IS NOT NULL AND m.id_subregion IS NOT NULL GROUP BY sr.id`,
      municipio: `SELECT m.id AS geo_id, MAX(m.nombre) AS nombre, COUNT(*) AS cnt FROM ${L}
               JOIN ${G}.dim_municipio m ON m.id = LEFT(l.id_geo,5)
               ${where} AND l.id_geo IS NOT NULL GROUP BY m.id`,
      zona: `SELECT z.id AS geo_id, MAX(z.nombre) AS nombre, COUNT(*) AS cnt FROM ${L}
               JOIN ${G}.dim_zona z ON z.id = LEFT(l.id_geo,8)
               ${where} AND CHAR_LENGTH(l.id_geo) >= 8 GROUP BY z.id`,
      comuna: `SELECT c.id AS geo_id, MAX(c.nombre) AS nombre, COUNT(*) AS cnt FROM ${L}
               JOIN ${G}.dim_comuna c ON c.id = LEFT(l.id_geo,11)
               ${where} AND CHAR_LENGTH(l.id_geo) >= 11 GROUP BY c.id`,
      barrio: `SELECT b.id AS geo_id, MAX(b.nombre) AS nombre, COUNT(*) AS cnt FROM ${L}
               JOIN ${G}.dim_barrio b ON b.id = l.id_geo
               ${where} AND CHAR_LENGTH(l.id_geo) = 15 GROUP BY b.id`,
    };

    const [tot, glob, dist, timeline, temasRows, geoRows, sinGeo] = await Promise.all([
      queryOne(`SELECT COUNT(*) AS n FROM ${L} ${where}`, params),
      queryOne(`SELECT COUNT(*) AS n FROM ${L}`),
      Promise.all(Object.entries(distDefs).map(async ([k, [col, order, limit]]) => [k, N(await query(catQuery({
        col: `l."${col}"`, from: L,
        where: `${where} AND l."${col}" IS NOT NULL AND l."${col}"::text <> ''`, order, limit }), params))])),
      query(`SELECT to_char(l.created_time, 'YYYY-MM') AS fecha, COUNT(*) AS nuevos FROM ${L} ${where}
             AND l.created_time IS NOT NULL GROUP BY 1 ORDER BY 1 ASC LIMIT 60`, params),
      query(`SELECT pt.tema_id, COUNT(DISTINCT l.id_lead) AS cnt FROM ${L}
             JOIN ${T}.import_log_leads_respuestas r ON r.lead_id = l.id_lead
             JOIN ${T}.pregunta_tema pt ON pt.pregunta_id = r.pregunta_id
             ${where} GROUP BY pt.tema_id`, params),
      query(geoAgg[nivelMapa], params),
      queryOne(`SELECT COUNT(*) AS n FROM ${L} ${where} AND l.id_geo IS NULL`, params),
    ]);

    const total = Number(tot.n), totalGlobal = Number(glob.n);
    const geoMap = geoRows.map((r) => ({ geo_id: String(r.geo_id), nombre: r.nombre, cnt: Number(r.cnt) }));
    const temasCnt = {};
    for (const r of temasRows) temasCnt[String(r.tema_id)] = Number(r.cnt);
    return {
      ok: true, total, total_global: totalGlobal,
      pct_del_total: totalGlobal > 0 ? Math.round((total / totalGlobal) * 10000) / 100 : 0,
      dist: Object.fromEntries(dist),
      timeline: timeline.map((r) => ({ fecha: r.fecha, nuevos: Number(r.nuevos) })),
      nivel_mapa: nivelMapa, geo_map: geoMap, sin_geo: Number(sinGeo.n),
      mapeados: geoMap.reduce((s, r) => s + r.cnt, 0), temas_cnt: temasCnt,
    };
  },

  async segmento_preguntas({ body }) {
    const { where, params } = buildSegmentWhere(filtrosDe(body));
    const rows = await query(`SELECT r.pregunta_id, COUNT(DISTINCT r.lead_id) AS n FROM ${T}.import_log_leads l
        JOIN ${T}.import_log_leads_respuestas r ON r.lead_id = l.id_lead ${where} GROUP BY r.pregunta_id`, params);
    const conteos = {};
    for (const r of rows) conteos[String(r.pregunta_id)] = Number(r.n);
    return { ok: true, conteos };
  },

  async segmento_respuestas({ body }) {
    const preguntaId = parseInt(body && body.pregunta_id, 10) || 0;
    if (!preguntaId) return { __status: 400, ok: false, error: 'Falta pregunta_id.' };
    const { where, params } = buildSegmentWhere(filtrosDe(body));
    const rows = await query(`SELECT mode() WITHIN GROUP (ORDER BY r.respuesta) AS respuesta, COUNT(*) AS n FROM ${T}.import_log_leads l
        JOIN ${T}.import_log_leads_respuestas r ON r.lead_id = l.id_lead
        ${where} AND r.pregunta_id = $${params.length + 1} GROUP BY ${ci('r.respuesta')} ORDER BY n DESC LIMIT 50`, [...params, preguntaId]);
    return { ok: true, pregunta_id: preguntaId, respuestas: rows.map((r) => ({ respuesta: r.respuesta, n: Number(r.n) })) };
  },

  async respuestas_muestra({ q }) {
    const preguntaId = parseInt(q.pregunta_id, 10) || 0;
    const importId = q.import_id ? parseInt(q.import_id, 10) || null : null;
    if (!preguntaId) return { __status: 400, ok: false, error: 'Falta pregunta_id.' };
    const params = importId ? [preguntaId, importId] : [preguntaId];
    const f = importId ? `AND r.lead_id IN (SELECT id_lead FROM ${T}.import_log_leads WHERE import_id = $2)` : '';
    const [filas, tot] = await Promise.all([
      query(`SELECT mode() WITHIN GROUP (ORDER BY r.respuesta) AS respuesta, COUNT(*) AS n FROM ${T}.import_log_leads_respuestas r
             WHERE r.pregunta_id = $1 ${f} GROUP BY ${ci('r.respuesta')} ORDER BY n DESC LIMIT 20`, params),
      queryOne(`SELECT COUNT(*) AS n FROM ${T}.import_log_leads_respuestas r WHERE r.pregunta_id = $1 ${f}`, params),
    ]);
    const total = Number(tot.n);
    return {
      ok: true, pregunta_id: preguntaId, total,
      respuestas: filas.map((r) => ({ respuesta: r.respuesta, n: Number(r.n), pct: total ? Math.round((100 * Number(r.n) / total) * 10) / 10 : 0 })),
    };
  },

  async buscar_respuestas({ q }) {
    const txt = String(q.q || '').trim();
    if ([...txt].length < 3) return { ok: true, hits: [] };
    const like = '%' + [...txt].slice(0, 80).join('').replace(/[\\%_]/g, (c) => '\\' + c) + '%';
    // sin distinguir mayúsculas ni tildes, como el LIKE de MariaDB con utf8mb4_unicode_ci
    const rows = await query(`SELECT r.pregunta_id, mode() WITHIN GROUP (ORDER BY r.respuesta) AS respuesta, COUNT(*) AS n
        FROM ${T}.import_log_leads_respuestas r
        WHERE ${ci('r.respuesta')} LIKE ${ci('$1')} GROUP BY r.pregunta_id, ${ci('r.respuesta')} ORDER BY n DESC LIMIT 60`, [like]);
    const hits = {};
    for (const r of rows) (hits[String(r.pregunta_id)] ||= []).push({ respuesta: r.respuesta, n: Number(r.n) });
    return { ok: true, hits };
  },
};

const csvCell = (v) => {
  if (v === null || v === undefined) return '';
  const s = String(v);
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
};

async function exportarCsv(req, res, body) {
  const { where, params } = buildSegmentWhere(filtrosDe(body));
  const d = new Date();
  const p2 = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}_${p2(d.getHours())}${p2(d.getMinutes())}`;
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="segmento_${stamp}.csv"`);
  res.write('﻿' + ['lead_id', 'nombre', 'email', 'telefono', 'sexo', 'rango_edad', 'estrato', 'nivel_educativo',
    'afiliacion_politica', 'plataforma', 'id_geo', 'departamento', 'municipio', 'created_time', 'campaign_name'].join(',') + '\r\n');
  // Paginación por clave (id_lead) para no cargar los ~140 mil leads de golpe en memoria.
  const pool = getPool();
  let last = 0;
  for (;;) {
    const rows = (await pool.query(`
      SELECT l.id_lead, l.id, l.nombre, l.email, l.telefono, l.sexo, l.rango_edad, l.estrato, l.nivel_educativo,
             l.afiliacion_politica, l.platform, l.id_geo, dpto.nombre AS departamento, m.nombre AS municipio,
             l.created_time, l.campaign_name
      FROM ${T}.import_log_leads l
      LEFT JOIN ${G}.dim_departamento dpto ON dpto.id = LEFT(l.id_geo,2)
      LEFT JOIN ${G}.dim_municipio m ON m.id = LEFT(l.id_geo,5)
      ${where} AND l.id_lead > $${params.length + 1}
      ORDER BY l.id_lead LIMIT 5000`, [...params, last])).rows;
    if (!rows.length) break;
    res.write(rows.map((r) => [r.id, r.nombre, r.email, r.telefono, r.sexo, r.rango_edad, r.estrato, r.nivel_educativo,
      r.afiliacion_politica, r.platform, r.id_geo, r.departamento, r.municipio, r.created_time, r.campaign_name]
      .map(csvCell).join(',') + '\r\n').join(''));
    last = rows[rows.length - 1].id_lead;
  }
  res.end();
}


// ── Importar desde la web: ayudas ─────────────────────────────────────────────────────────────
function soloAdmin(req) {
  const u = req && req._user;
  return u && u.rol === 'admin' ? null : { __status: 403, ok: false, error: 'Importar desde la web es solo para administradores.' };
}
let _refs = null;   // referencias (candidatos, temas, diccionario de nombres): cuestan unos segundos, se reutilizan
async function referencias() {
  if (_refs && Date.now() - _refs.t < 10 * 60_000) return _refs.v;
  const v = await cargarReferencias(); _refs = { t: Date.now(), v }; return v;
}
let _arch = null;   // última hoja descargada: los lotes de una misma importación llegan seguidos a la misma instancia
async function descargarCacheado(ref) {
  if (_arch && _arch.ref === ref && Date.now() - _arch.t < 5 * 60_000) return _arch.v;
  _arch = null; const v = await descargarDrive(ref); _arch = { ref, t: Date.now(), v }; return v;
}
// Vista previa común (Drive o archivo subido). Con `config` solo mide; sin ella, detecta la mejor según la carga anterior.
async function previewDesdeFilas({ encabezados, filas, archivo, hoja, config }) {
  const t0 = Date.now();
  const tipos = tiposDeColumna(encabezados);
  const geo = await cargarGeo(); const refs = await referencias();
  const dic = construirDiccionarioNombres(refs.dicFilas);
  if (config) return { ok: true, ...(await resumenConfig(encabezados, filas, tipos, config, geo, dic, T)) };
  const REGLA = [{ from: 'adset_name', delimiter: '_', position: 0, target: 'subregion' }];
  let mejor = { extracciones: [], autoGeo: { levels: ['municipio'], source: 'adset_name' }, mpioDefault: null }, coincidencia = null, dominante = null;
  // ¿La encuesta ya está cargada? Por nombre de archivo y hoja, o porque la mayoría de los registros de la muestra ya existen
  // (la misma encuesta copiada o renombrada). Se compara contra TODOS los registros ya guardados, no solo la última carga:
  // tras una carga incremental la última solo contiene los nuevos.
  const porNombre = archivo ? await queryOne(`SELECT id, tipo FROM ${T}.import_log WHERE archivo = $1 AND hoja = $2 ORDER BY id DESC LIMIT 1`, [archivo, hoja]) : null;
  const ids = construirLeads(encabezados, filas, tipos, { geo, dicNombres: dic, tipoImport: 'leads', extracciones: [], autoGeo: null, mpioDefault: null }).leads.map((x) => x.lead.id);
  const prev = ids.length ? await query(`SELECT l.id, l.id_geo, l.import_id, il.tipo FROM ${T}.import_log_leads l JOIN ${T}.import_log il ON il.id = l.import_id WHERE l.id = ANY($1::text[])`, [ids]) : [];
  const previa = Boolean(porNombre) || (ids.length > 0 && prev.length >= ids.length * 0.5);
  // Carga de la que se hereda la clasificación electoral: la del mismo nombre o la que más registros comparte.
  const porImport = new Map(); for (const x of prev) porImport.set(x.import_id, (porImport.get(x.import_id) || 0) + 1);
  const previaId = previa ? (porNombre?.id ?? [...porImport.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null) : null;
  const electoral = porNombre?.tipo === 'electoral' || prev.some((x) => x.tipo === 'electoral');
  // Con mapeo de candidatos (import_electoral) la web no puede reproducir los conteos: esa carga queda para la versión local.
  const conMapeo = previa && electoral ? Boolean(await queryOne(`SELECT 1 AS n FROM ${T}.import_electoral WHERE import_id = ANY($1::int[]) LIMIT 1`, [[...porImport.keys(), ...(porNombre ? [porNombre.id] : [])]])) : false;
  if (previa) {
    const pm = new Map(prev.map((x) => [x.id, x.id_geo ?? null]));
    const cont = new Map(); for (const x of prev) if ((x.id_geo || '').length >= 5) cont.set(x.id_geo.slice(0, 5), (cont.get(x.id_geo.slice(0, 5)) || 0) + 1);
    const top = [...cont.entries()].sort((a, b) => b[1] - a[1])[0];
    const m = top ? geo.munPorId.get(top[0]) : null;
    if (m) dominante = { id: m.id, nombre: m.nombre, departamento: geo.depPorId.get(m.id_departamento)?.nombre || '' };
    let mejorPct = -1;
    const AUTOS = [null, { levels: ['municipio'], source: 'adset_name' }, { levels: ['geo_departamento', 'municipio'], source: 'adset_name' }];
    for (const ex of [[], REGLA]) for (const auto of AUTOS) for (const md of dominante ? [null, dominante] : [null]) {
      const r = construirLeads(encabezados, filas, tipos, { geo, dicNombres: dic, tipoImport: 'leads', extracciones: ex, autoGeo: auto, mpioDefault: md });
      let ok = 0, n = 0; for (const { lead } of r.leads) { if (!pm.has(lead.id)) continue; n++; if ((lead.id_geo ?? null) === pm.get(lead.id)) ok++; }
      if (!n) continue;
      const pct = ok / n;
      if (pct > mejorPct + 1e-9) { mejorPct = pct; mejor = { extracciones: ex, autoGeo: auto, mpioDefault: md }; coincidencia = Math.round(pct * 1000) / 10; }
    }
  }
  return { ok: true, ...(await resumenConfig(encabezados, filas, tipos, mejor, geo, dic, T)), config: mejor, coincidencia, tiene_carga_previa: previa, previa_electoral: electoral, con_mapeo: conMapeo, previa_id: previaId, dominante,
    columnas: encabezados.map((h, i) => ({ h, tipo: tipos[i] })).filter((c) => c.h !== null && c.tipo !== '__skip' && c.tipo !== '__eav').map((c) => `${c.h} → ${c.tipo}`),
    preguntas: tipos.filter((t) => t === '__eav').length, ms: Date.now() - t0 };
}

// Mapeo elegido en el paso «Columnas»: {índice: campo | '__eav' | '__skip'}. Las columnas fijas de Meta no cambian.
const DESTINOS = new Set(['__eav', '__skip', 'nombre', 'email', 'telefono', 'sexo', 'rango_edad', 'estrato', 'afiliacion_politica', 'nivel_educativo',
  'geo_departamento', 'subregion', 'municipio', 'zona', 'comuna_localidad', 'barrio', 'intencion_voto', 'simpatia_partido', 'conocimiento_candidato',
  'evaluacion_candidato', 'participacion_electoral', 'imagen_candidato']);
const FIJAS = new Set(['lead_id', 'created_time', 'ad_id', 'ad_name', 'adset_id', 'adset_name', 'campaign_id', 'campaign_name', 'form_id', 'form_name', 'is_organic', 'platform']);
function aplicarMapeo(tipos, mapeo) {
  if (!mapeo) return tipos;
  return tipos.map((t, i) => (!FIJAS.has(t) && DESTINOS.has(mapeo[i]) ? mapeo[i] : t));
}

// Igual que 'valores_unicos' del PHP: hasta 200 valores distintos por pregunta, del más al menos frecuente.
function contarValores(encabezados, filas, headers, normalizar) {
  const quiero = new Map(headers.map((h) => [String(h), normalizar(h)]));
  const idx = []; encabezados.forEach((h, i) => { if (h !== null && quiero.has(String(h))) idx.push([i, quiero.get(String(h))]); });
  const cont = new Map();
  for (const f of filas) for (const [i, preg] of idx) {
    const c = cont.get(preg) || { m: new Map(), truncado: false, vacias: 0 }; cont.set(preg, c);
    const v = String(f[i] ?? '').trim().slice(0, 200);
    if (v === '') c.vacias++;
    else if (!c.m.has(v) && c.m.size >= 200) c.truncado = true;
    else c.m.set(v, (c.m.get(v) || 0) + 1);
  }
  return Object.fromEntries([...cont].map(([p, c]) => [p, { valores: [...c.m].sort((a, b) => b[1] - a[1]).map(([valor, n]) => ({ valor, n })), truncado: c.truncado, vacias: c.vacias }]));
}

// Escribe un lote ya leído (Drive o archivo subido).
async function loteDesdeFilas({ encabezados, filas, hayMas, desde, archivo, hoja, config = {}, urlArchivo, import_id: importId0 = null, null_meta: nullMeta0 = 0 }) {
  const t0 = Date.now();
  let importId = importId0, nullMeta = Number(nullMeta0);
  const tipos = aplicarMapeo(tiposDeColumna(encabezados), config.mapeo);
  const geo = await cargarGeo(); const refs = await referencias();
  const r = construirLeads(encabezados, filas, tipos, { geo, dicNombres: construirDiccionarioNombres(refs.dicFilas), tipoImport: 'leads',
    extracciones: config.extracciones || [], autoGeo: config.autoGeo || null, mpioDefault: config.mpioDefault || null });
  if (!importId) importId = await crearImportacion({ archivo, hoja, notas: 'Importado desde la web', urlArchivo, heredaDe: Number(config.heredaDe) || null });
  const electoral = config.electoral?.tipo_encuesta ? config.electoral : null;
  if (electoral && !importId0) await marcarElectoral(importId, electoral);
  const w = await escribirLote(importId, r.leads, refs, { proc: r.proc, dupFile: r.dupFile });
  nullMeta += r.nullMeta;
  if (!hayMas) {
    await cerrarImportacion(importId, { nullMeta });
    if (electoral) { await guardarConteosElectorales(importId, electoral, refs); await query(`DELETE FROM ${T}.cache_dims`).catch(() => {}); }
  }
  const leidas = filas.length;
  return { ok: true, import_id: importId, siguiente: desde + leidas, hay_mas: hayMas, null_meta: nullMeta,
    lote: { leidas, procesadas: r.proc, insertadas: w.ins, duplicadas: r.dupFile + w.dupDb, sin_ids_meta: r.nullMeta, respuestas: w.respuestas, preguntas_nuevas: w.preguntasNuevas }, ms: Date.now() - t0 };
}

async function resumenConfig(encabezados, filas, tipos, cfg, geo, dic, T) {
  const r = construirLeads(encabezados, filas, tipos, { geo, dicNombres: dic, tipoImport: 'leads', extracciones: cfg.extracciones || [], autoGeo: cfg.autoGeo || null, mpioDefault: cfg.mpioDefault || null });
  const ids = r.leads.map((x) => x.lead.id); let existentes = 0;
  for (let i = 0; i < ids.length; i += 5000) existentes += Number((await queryOne(`SELECT count(*) AS n FROM ${T}.import_log_leads WHERE id = ANY($1::text[])`, [ids.slice(i, i + 5000)])).n);
  const n = r.leads.length || 1, c = (f) => r.leads.filter((x) => f(x.lead)).length;
  return { muestra: filas.length, validas: r.leads.length, ya_estan: existentes, nuevas: r.leads.length - existentes, sin_ids_meta: r.nullMeta,
    con_municipio_pct: Math.round(c((l) => (l.id_geo || '').length >= 5) * 1000 / n) / 10, con_depto_pct: Math.round(c((l) => (l.id_geo || '').length >= 2) * 1000 / n) / 10,
    con_sexo_pct: Math.round(c((l) => l.sexo) * 1000 / n) / 10, con_edad_pct: Math.round(c((l) => l.rango_edad) * 1000 / n) / 10 };
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const usuario = await requireUser(req, res);
  if (!usuario) return;
  req._user = usuario;
  const q = req.query || {};
  let body = req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body) ? req.body : {};
  if (Buffer.isBuffer(req.body) && req.body.length) {   // lotes del navegador: JSON comprimido con gzip (Vercel limita el cuerpo a 4,5 MB)
    try { body = JSON.parse(gunzipSync(req.body).toString('utf8')); }
    catch { return res.status(400).json({ ok: false, error: 'No se pudo leer el lote enviado (gzip/JSON inválido).' }); }
  }
  const action = q.action || body.action || '';
  try {
    if (action === 'segmento_export') return await exportarCsv(req, res, body);
    const fn = ACCIONES[action];
    if (!fn) {
      const solo = ['import', 'preview', 'get_sheets', 'reset_db', 'delete_import', 'set_etapa', 'set_url_carpeta',
        'set_url_archivo', 'enrich_existing', 'add_candidato', 'add_partido', 'registrar_preguntas', 'crear_tema', 'temas_guardar',
        'pregunta_editar', 'pregunta_eliminar', 'pregunta_electoral_set', 'encuesta_meta_set', 'hoja_nuevos'];
      const msg = solo.includes(action)
        ? `La acción «${action}» modifica datos y solo está disponible en la versión local (la web es de solo lectura).`
        : `Acción no reconocida o aún no portada a la web: ${action}`;
      return res.status(solo.includes(action) ? 403 : 400).json({ ok: false, error: msg });
    }
    const out = CACHEABLES.has(action) ? await ejecutarCacheado(action, q, body) : await fn({ q, body, req });
    const status = out && out.__status;
    if (status) { delete out.__status; return res.status(status).json(out); }
    return res.json(out);
  } catch (e) {
    const analitica = ['analytics', 'segmentar'].includes(action);
    return res.status(analitica ? 400 : 500).json({ ok: false, error: (analitica ? `Error en ${action}: ` : '') + e.message });
  }
}
