// Escritura en Supabase del importador web: un lote de leads con sus respuestas, en una transacción.
// Las tablas de Supabase no generan ids solas (se copiaron de MariaDB sin AUTO_INCREMENT): se asignan MAX(id)+n
// bajo un bloqueo consultivo, así que dos lotes nunca se pisan.
import { getPool, query } from './db.js';
import { normalizarPregunta, normalizarRespuesta } from './importar.js';

const T = 'c98_get';
const LOCK = 7002;
const lower = (s) => s.toLowerCase();
const normBasico = (s) => lower(s).replace(/[áéíóúüñ]/g, (c) => ({ á: 'a', é: 'e', í: 'i', ó: 'o', ú: 'u', ü: 'u', ñ: 'n' })[c]).replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
const KW_ELECTORAL = ['candidat', 'votar', 'voto', 'votos', 'presiden', 'alcald', 'gobernado', 'concej', 'senado', 'congres', 'partido pol', 'elecci', 'sufrag',
  'confiar', 'intencion', 'aprueba', 'campana pol', 'precandidat', 'va a ganar', 'uribe', 'uribis', 'petrist', 'abstencion'];
const esElectoralPorKeyword = (pregLower) => { const n = normBasico(pregLower); return KW_ELECTORAL.some((kw) => new RegExp('(?<![a-z0-9])' + kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).test(n)); };

/** ¿Pregunta electoral con confianza alta? (palabra clave o candidato del catálogo), igual que analizarElectoral(). */
function esElectoral(pregLower, candidatos) {
  const n = normBasico(pregLower); if (n === '') return false;
  if (esElectoralPorKeyword(pregLower)) return true;
  const hay = ` ${n} `;
  if (candidatos.some((c) => c !== '' && hay.includes(` ${c} `))) return true;
  const m = n.match(/\b(?:conoce|conoces|conocen|conocio)\s+a\s+(.+)$/);
  if (m) { const w = m[1].trim().split(' '); if (candidatos.some((c) => w.every((x) => c.split(' ').includes(x)))) return true; }
  return false;
}

/** Datos de referencia que se leen una vez por llamada: candidatos, palabras clave de temas y diccionario de nombres. */
export async function cargarReferencias() {
  const [cand, temas] = await Promise.all([
    query(`SELECT nombre_completo FROM ${T}.dim_candidato`),
    query(`SELECT id, keywords FROM ${T}.dim_tema`),
  ]);
  const temasKw = temas.map((t) => { let kws = []; try { kws = JSON.parse(t.keywords || '[]'); } catch { /* sin palabras */ } return { id: t.id, kws }; });
  const dicFilas = await query(`SELECT split_part(btrim(nombre),' ',1) AS pn, lower(sexo) AS sx, count(*) AS n FROM ${T}.import_log_leads
                                WHERE nombre IS NOT NULL AND nombre <> '' AND sexo IN ('Hombre','Mujer') GROUP BY 1,2`);
  return { candidatos: cand.map((c) => normBasico(c.nombre_completo || '')), temasKw, dicFilas };
}

export async function crearImportacion({ archivo, hoja, notas, urlCarpeta, urlArchivo, heredaDe = null }) {
  const cli = await getPool().connect();
  try {
    await cli.query('BEGIN'); await cli.query('SELECT pg_advisory_xact_lock($1)', [LOCK]);
    const r = await cli.query(`INSERT INTO ${T}.import_log (id, archivo, hoja, importado_en, filas_proc, filas_ins, filas_dup, filas_err, notas, etapa, url_carpeta, url_archivo, tipo)
      VALUES ((SELECT COALESCE(MAX(id),0)+1 FROM ${T}.import_log), $1,$2, now() AT TIME ZONE 'America/Bogota', 0,0,0,0, $3, 'importado', $4, $5, 'leads') RETURNING id`,
      [archivo, hoja, notas || null, urlCarpeta || null, urlArchivo || null]);
    // Carga incremental de una encuesta ya cargada: conserva su clasificación (electoral, lista, nivel).
    if (heredaDe) await cli.query(`UPDATE ${T}.import_log n SET tipo = p.tipo, tipo_encuesta = p.tipo_encuesta, lista_eleccion = p.lista_eleccion, nivel_eleccion = p.nivel_eleccion
      FROM ${T}.import_log p WHERE n.id = $1 AND p.id = $2`, [r.rows[0].id, heredaDe]);
    await cli.query('COMMIT'); return r.rows[0].id;
  } catch (e) { await cli.query('ROLLBACK').catch(() => {}); throw e; } finally { cli.release(); }
}

const fechaCampana = (c) => {
  const m = String(c ?? '').match(/^(\d{2})(\d{2})(\d{2})/); if (!m) return null;
  const y = 2000 + +m[1], mo = +m[2], d = +m[3];
  if (y < 2020 || y > 2099 || mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const f = new Date(Date.UTC(y, mo - 1, d)); if (f.getUTCMonth() !== mo - 1) return null;
  return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
};

/** Reconoce o crea en el catálogo las preguntas (texto normalizado) y clasifica las nuevas por palabras clave.
 *  Va dentro de una transacción con el bloqueo LOCK. Devuelve { preguntas: Map(texto → id), nuevas }. */
export async function registrarPreguntas(cli, lista, refs) {
  const preguntas = new Map(); let creadas = 0;
    if (lista.length) {
      const alias = await cli.query(`SELECT a.alias, a.pregunta_id FROM ${T}.import_log_leads_preguntas_alias a JOIN ${T}.import_log_leads_preguntas p ON p.id = a.pregunta_id WHERE a.alias = ANY($1::text[])`, [lista]);
      for (const a of alias.rows) preguntas.set(a.alias, a.pregunta_id);
      const resto = lista.filter((p) => !preguntas.has(p));
      if (resto.length) {
        // coincidencia sin distinguir mayúsculas ni tildes (como la collation del PHP)
        const quita = (s) => lower(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '');
        const ex = await cli.query(`SELECT id, pregunta FROM ${T}.import_log_leads_preguntas ORDER BY id`);   // ~1.300 filas: se compara en JS
        const porSin = new Map(); for (const e of ex.rows) { const k = quita(e.pregunta); if (!porSin.has(k)) porSin.set(k, e.id); }
        const nuevas = [];
        for (const p of resto) { const id = porSin.get(quita(p)); if (id) preguntas.set(p, id); else nuevas.push(p); }
        if (nuevas.length) {
          const b0 = Number((await cli.query(`SELECT COALESCE(MAX(id),0) AS m FROM ${T}.import_log_leads_preguntas`)).rows[0].m);
          const rows = nuevas.map((p, i) => ({ id: b0 + i + 1, pregunta: p, es: esElectoral(lower(p), refs.candidatos) ? 1 : 0 }));
          await cli.query(`INSERT INTO ${T}.import_log_leads_preguntas (id, pregunta, es_electoral) SELECT id, pregunta, es FROM jsonb_to_recordset($1::jsonb) AS x(id int, pregunta text, es smallint)`, [JSON.stringify(rows)]);
          for (const r of rows) preguntas.set(r.pregunta, r.id);
          creadas = rows.length;
          const pt = []; let t0 = Number((await cli.query(`SELECT COALESCE(MAX(id),0) AS m FROM ${T}.pregunta_tema`)).rows[0].m);
          for (const r of rows) if (!r.es) {
            const pl = lower(r.pregunta);
            for (const tm of refs.temasKw) if (tm.kws.some((kw) => pl.includes(kw))) pt.push({ id: ++t0, pregunta_id: r.id, tema_id: tm.id });
          }
          if (pt.length) await cli.query(`INSERT INTO ${T}.pregunta_tema (id, pregunta_id, tema_id, origen, pendiente_revision, creado_en)
            SELECT id, pregunta_id, tema_id, 'auto', 1, now() FROM jsonb_to_recordset($1::jsonb) AS x(id int, pregunta_id int, tema_id int) ON CONFLICT (pregunta_id, tema_id) DO NOTHING`, [JSON.stringify(pt)]);
        }
      }
    }
  return { preguntas, nuevas: creadas };
}

/**
 * Escribe un lote. `items` = [{lead, eav}] ya construidos (construirLeads). Devuelve los contadores del lote.
 */
export async function escribirLote(importId, items, refs, meta = {}) {
  const cli = await getPool().connect();
  const res = { ins: 0, dupDb: 0, respuestas: 0, preguntasNuevas: 0, sexoCompletados: 0 };
  try {
    await cli.query('BEGIN');
    await cli.query('SELECT pg_advisory_xact_lock($1)', [LOCK]);

    // 1) ¿cuáles ya existen? (por id de Meta; y por email para filas sin id)
    const ids = items.map((x) => x.lead.id);
    const existentes = new Map();
    for (let i = 0; i < ids.length; i += 5000) {
      const r = await cli.query(`SELECT id_lead, id, sexo FROM ${T}.import_log_leads WHERE id = ANY($1::text[])`, [ids.slice(i, i + 5000)]);
      for (const x of r.rows) existentes.set(x.id, x);
    }
    const emails = items.filter((x) => x.lead._email_check).map((x) => String(x.lead.email).trim());
    const emailsBD = new Set();
    if (emails.length) { const r = await cli.query(`SELECT email FROM ${T}.import_log_leads WHERE email = ANY($1::text[])`, [emails]); for (const x of r.rows) emailsBD.add(x.email); }

    const nuevos = [];
    for (const it of items) {
      if (it.lead._email_check && emailsBD.has(String(it.lead.email).trim()) && !existentes.has(it.lead.id)) { res.dupDb++; continue; }
      (existentes.has(it.lead.id) ? [] : nuevos).push(it);
      if (existentes.has(it.lead.id)) res.dupDb++;
    }

    // 2) leads nuevos
    const base = Number((await cli.query(`SELECT COALESCE(MAX(id_lead),0) AS m FROM ${T}.import_log_leads`)).rows[0].m);
    const numId = new Map(); for (const [k, v] of existentes) numId.set(k, v.id_lead);
    const filas = nuevos.map((it, i) => {
      const l = it.lead; numId.set(l.id, base + i + 1);
      return { id_lead: base + i + 1, import_id: importId, id: l.id, created_time: l.created_time, ad_id: l.ad_id, ad_name: l.ad_name, adset_id: l.adset_id, adset_name: l.adset_name,
        campaign_id: l.campaign_id, campaign_name: l.campaign_name, form_id: l.form_id, form_name: l.form_name, is_organic: l.is_organic, platform: l.platform,
        nombre: l.nombre, email: l.email, telefono: l.telefono, sexo: l.sexo, sexo_origen: l.sexo !== null ? l._sexo_origen : null, rango_edad: l.rango_edad,
        estrato: l.estrato, afiliacion_politica: l.afiliacion_politica, nivel_educativo: l.nivel_educativo, id_geo: l.id_geo, grupo_estimacion: l.grupo_estimacion ?? null,
        fecha_ref: fechaCampana(l.campaign_name) };
    });
    for (let i = 0; i < filas.length; i += 2000) {
      await cli.query(`INSERT INTO ${T}.import_log_leads (id_lead, import_id, id, created_time, ad_id, ad_name, adset_id, adset_name, campaign_id, campaign_name, form_id, form_name,
          is_organic, platform, nombre, email, telefono, sexo, sexo_origen, rango_edad, estrato, afiliacion_politica, nivel_educativo, id_geo, grupo_estimacion, fecha_ref)
        SELECT x.id_lead, x.import_id, x.id, x.created_time, x.ad_id, x.ad_name, x.adset_id, x.adset_name, x.campaign_id, x.campaign_name, x.form_id, x.form_name,
          x.is_organic, x.platform, x.nombre, x.email, x.telefono, x.sexo, x.sexo_origen, x.rango_edad, x.estrato, x.afiliacion_politica, x.nivel_educativo, x.id_geo, x.grupo_estimacion, x.fecha_ref
        FROM jsonb_to_recordset($1::jsonb) AS x(id_lead int, import_id int, id text, created_time timestamp, ad_id text, ad_name text, adset_id text, adset_name text, campaign_id text,
          campaign_name text, form_id text, form_name text, is_organic smallint, platform text, nombre text, email text, telefono text, sexo text, sexo_origen text, rango_edad text,
          estrato smallint, afiliacion_politica text, nivel_educativo text, id_geo text, grupo_estimacion text, fecha_ref date)`, [JSON.stringify(filas.slice(i, i + 2000))]);
    }
    res.ins = nuevos.length;

    // 3) lead existente sin sexo: se completa con el de este archivo (si lo tenía, no se toca)
    const compl = items.filter((it) => existentes.has(it.lead.id) && !it.lead._email_check && it.lead.sexo && !(existentes.get(it.lead.id).sexo))
      .map((it) => ({ id: it.lead.id, sexo: it.lead.sexo, o: it.lead._sexo_origen }));
    if (compl.length) {
      const r = await cli.query(`UPDATE ${T}.import_log_leads l SET sexo = x.sexo, sexo_origen = x.o FROM jsonb_to_recordset($1::jsonb) AS x(id text, sexo text, o text)
        WHERE l.id = x.id AND (l.sexo IS NULL OR l.sexo = '')`, [JSON.stringify(compl)]);
      res.sexoCompletados = r.rowCount;
    }

    // 4) catálogo de preguntas
    const brutas = new Set();
    for (const it of items) for (const k of it.eav.keys()) brutas.add(normalizarPregunta(k));
    const { preguntas, nuevas: preguntasNuevas } = await registrarPreguntas(cli, [...brutas], refs);
    res.preguntasNuevas = preguntasNuevas;

    // 5) respuestas (si el lead ya tenía esa pregunta, gana la del archivo más reciente)
    const resp = new Map();
    for (const it of items) {
      const lid = numId.get(it.lead.id); if (!lid || (existentes.has(it.lead.id) && it.lead._email_check)) continue;
      for (const [k, v] of it.eav) { const pid = preguntas.get(normalizarPregunta(k)); if (pid) resp.set(`${lid}|${pid}`, { lead_id: lid, pregunta_id: pid, respuesta: normalizarRespuesta(v) }); }
    }
    const rows = [...resp.values()];
    if (rows.length) {
      let r0 = Number((await cli.query(`SELECT COALESCE(MAX(id),0) AS m FROM ${T}.import_log_leads_respuestas`)).rows[0].m);
      for (let i = 0; i < rows.length; i += 5000) {
        const trozo = rows.slice(i, i + 5000).map((r) => ({ ...r, id: ++r0 }));
        await cli.query(`INSERT INTO ${T}.import_log_leads_respuestas (id, lead_id, pregunta_id, respuesta)
          SELECT id, lead_id, pregunta_id, respuesta FROM jsonb_to_recordset($1::jsonb) AS x(id int, lead_id int, pregunta_id int, respuesta text)
          ON CONFLICT (lead_id, pregunta_id) DO UPDATE SET respuesta = EXCLUDED.respuesta`, [JSON.stringify(trozo)]);
      }
      res.respuestas = rows.length;
    }

    // 6) contadores de la importación (se acumulan: el lote puede repetirse sin romper nada)
    await cli.query(`UPDATE ${T}.import_log SET filas_proc = filas_proc + $2, filas_ins = filas_ins + $3, filas_dup = filas_dup + $4, filas_err = filas_err + $5 WHERE id = $1`,
      [importId, meta.proc ?? items.length, res.ins, (meta.dupFile ?? 0) + res.dupDb, meta.err ?? 0]);
    await cli.query('COMMIT');
    return res;
  } catch (e) { await cli.query('ROLLBACK').catch(() => {}); throw e; } finally { cli.release(); }
}

/** Cierre de la importación: periodo de los leads sin fecha, nota de filas sin ids de Meta y pesos de estimación por subregión. */
export async function cerrarImportacion(importId, { nullMeta = 0 } = {}) {
  await query(`UPDATE ${T}.import_log_leads SET fecha_ref = NULL WHERE import_id = $1 AND (fecha_ref < '2020-01-01' OR fecha_ref > '2099-12-31')`, [importId]);
  await query(`UPDATE ${T}.import_log_leads l SET fecha_ref = m.f
    FROM (SELECT campaign_name, (max(created_time))::date AS f FROM ${T}.import_log_leads
          WHERE created_time >= '2000-01-01' AND campaign_name IN (SELECT DISTINCT campaign_name FROM ${T}.import_log_leads WHERE import_id = $1 AND fecha_ref IS NULL AND campaign_name <> '')
          GROUP BY campaign_name) m
    WHERE l.import_id = $1 AND l.fecha_ref IS NULL AND m.campaign_name = l.campaign_name`, [importId]);
  await query(`UPDATE ${T}.import_log_leads SET fecha_ref = created_time::date WHERE import_id = $1 AND fecha_ref IS NULL AND created_time >= '2000-01-01'`, [importId]);
  if (nullMeta > 0) await query(`UPDATE ${T}.import_log SET notas = COALESCE(notas,'') || $2 WHERE id = $1`, [importId, ` | ${nullMeta} filas sin IDs Meta omitidas`]);
  const base = (grupo, cond) => `SELECT ${grupo} AS grupo, m.id AS id_municipio, COUNT(*) AS n FROM ${T}.import_log_leads l
      JOIN c98_geo.dim_municipio m ON m.id = LEFT(l.id_geo, 5) WHERE CHAR_LENGTH(l.id_geo) >= 5 AND ${cond} GROUP BY m.id_subregion, m.id`;
  const u = `${base('m.id_subregion', 'm.id_subregion IS NOT NULL')} UNION ALL ${base("'05S07X'", "m.id_subregion = '05S07' AND m.id <> '05001'")}`;
  const cli = await getPool().connect();
  try {
    await cli.query('BEGIN');
    await cli.query(`DELETE FROM ${T}.geo_peso_estimacion`);
    await cli.query(`INSERT INTO ${T}.geo_peso_estimacion (grupo, id_municipio, n_leads, peso, calculado_en)
      SELECT t.grupo, t.id_municipio, t.n, t.n::numeric / s.total, now() FROM (${u}) t JOIN (SELECT grupo, SUM(n) AS total FROM (${u}) x GROUP BY grupo) s ON s.grupo = t.grupo`);
    await cli.query('COMMIT');
  } catch (e) { await cli.query('ROLLBACK').catch(() => {}); throw e; } finally { cli.release(); }
}

/** Clasificación electoral elegida en el asistente (port del `electoral_ctx` de leads_importer.php). */
export async function marcarElectoral(importId, e) {
  await query(`UPDATE ${T}.import_log SET tipo = 'electoral', tipo_encuesta = $2, lista_eleccion = $3, nivel_eleccion = $4 WHERE id = $1`,
    [importId, String(e.tipo_encuesta), e.tipo_eleccion_sel ? String(e.tipo_eleccion_sel).toUpperCase() : null, e.nivel || null]);
}

/** Al terminar la carga: una fila por pregunta × candidato con las respuestas de ESTA importación. Repetible sin duplicar. */
export async function guardarConteosElectorales(importId, e, refs) {
  const columnas = Object.entries(e.col_meta || {}).filter(([, m]) => m && m.pregunta);
  if (!columnas.length) return 0;
  const { preguntas } = await registrarPreguntasSueltas(columnas.map(([, m]) => normalizarPregunta(String(m.pregunta))), refs);
  const cli = await getPool().connect();
  let filas = 0;
  try {
    await cli.query('BEGIN'); await cli.query('SELECT pg_advisory_xact_lock($1)', [LOCK]);
    await cli.query(`DELETE FROM ${T}.import_electoral WHERE import_id = $1`, [importId]);
    const lista = e.tipo_eleccion_sel ? String(e.tipo_eleccion_sel).toUpperCase() : null;
    const part = lista ? (await cli.query(`SELECT id_participacion FROM ${T}.dim_participacion WHERE tipo_eleccion = $1 LIMIT 1`, [lista])).rows[0]?.id_participacion ?? null : null;
    let id = Number((await cli.query(`SELECT COALESCE(MAX(id),0) AS m FROM ${T}.import_electoral`)).rows[0].m);
    for (const [clave, m] of columnas) {
      const pid = preguntas.get(normalizarPregunta(String(m.pregunta))); if (!pid) continue;
      await cli.query(`UPDATE ${T}.import_log_leads_preguntas SET es_electoral = 1 WHERE id = $1`, [pid]);
      const r = await cli.query(`SELECT r.respuesta, COUNT(*)::int AS n FROM ${T}.import_log_leads_respuestas r
        JOIN ${T}.import_log_leads l ON l.id_lead = r.lead_id WHERE l.import_id = $1 AND r.pregunta_id = $2 GROUP BY r.respuesta`, [importId, pid]);
      const porResp = new Map(r.rows.map((x) => [x.respuesta, x.n]));
      const porCand = new Map(), vistas = new Set();
      for (const [valor, info] of Object.entries((e.value_maps || {})[clave] || {})) {
        const cand = Number(info?.candidato_id), v = normalizarRespuesta(valor);
        if (!(cand > 0) || vistas.has(v)) continue; vistas.add(v);
        porCand.set(cand, (porCand.get(cand) || 0) + (porResp.get(v) || 0));
      }
      for (const [cand, total] of porCand) {
        await cli.query(`INSERT INTO ${T}.import_electoral (id, import_id, id_participacion, electoral_objetivo, pregunta, id_candidato, total_respuestas, creado_en)
          VALUES ($1,$2,$3,$4,$5,$6,$7, now() AT TIME ZONE 'America/Bogota')`, [++id, importId, part, String(m.field || 'general').slice(0, 60), String(m.pregunta).slice(0, 500), cand, total]);
        filas++;
      }
    }
    await cli.query('COMMIT'); return filas;
  } catch (err) { await cli.query('ROLLBACK').catch(() => {}); throw err; } finally { cli.release(); }
}

/** Alta rápida desde el paso «Electoral»: candidato (y su candidatura) o partido. */
export async function crearCatalogoElectoral(tabla, datos) {
  const cli = await getPool().connect();
  try {
    await cli.query('BEGIN'); await cli.query('SELECT pg_advisory_xact_lock($1)', [LOCK]);
    const col = tabla === 'partido' ? ['dim_partido', 'id_partido', 'nombre_partido'] : ['dim_candidato', 'id_candidato', 'nombre_completo'];
    const ya = (await cli.query(`SELECT ${col[1]} AS id, ${col[2]} AS nombre FROM ${T}.${col[0]} WHERE lower(${col[2]}) = lower($1) LIMIT 1`, [datos.nombre])).rows[0];
    if (ya) { await cli.query('COMMIT'); return { ...ya, existing: true }; }
    const id = Number((await cli.query(`SELECT COALESCE(MAX(${col[1]}),0) AS m FROM ${T}.${col[0]}`)).rows[0].m) + 1;
    if (tabla === 'partido') await cli.query(`INSERT INTO ${T}.dim_partido (id_partido, nombre_partido, sigla, activo) VALUES ($1,$2,$3,1)`, [id, datos.nombre, datos.sigla]);
    else {
      const key = lower(datos.nombre).normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '_');
      await cli.query(`INSERT INTO ${T}.dim_candidato (id_candidato, nombre_completo, candidato_key, id_partido, espectro) VALUES ($1,$2,$3,$4,$5)`,
        [id, datos.nombre, key, datos.idPartido, datos.espectro]);
      const cargo = { PRESIDENCIAL: 'PRESIDENTE', PRESIDENTE: 'PRESIDENTE', TERRITORIAL: 'ALCALDE', ALCALDE: 'ALCALDE', CAMARA: 'REPRESENTANTE', REPRESENTANTE: 'REPRESENTANTE', SENADO: 'SENADO', GOBERNADOR: 'GOBERNADOR' }[datos.tipo];
      if (cargo && datos.anio) await cli.query(`INSERT INTO ${T}.dim_candidatura (id_candidatura, id_candidato, nombre_corto, cargo, anio_eleccion, vuelta, tipo_eleccion)
        VALUES ((SELECT COALESCE(MAX(id_candidatura),0)+1 FROM ${T}.dim_candidatura), $1,$2,$3,$4,$5,$6)`, [id, datos.nombre.split(' ')[0], cargo, datos.anio, datos.vuelta, datos.tipo]);
    }
    await cli.query('COMMIT'); return { id, nombre: datos.nombre, existing: false };
  } catch (err) { await cli.query('ROLLBACK').catch(() => {}); throw err; } finally { cli.release(); }
}

/** Misma transacción y bloqueo que los lotes, para registrar preguntas desde el paso «Temas» (antes de importar). */
export async function registrarPreguntasSueltas(lista, refs) {
  const cli = await getPool().connect();
  try {
    await cli.query('BEGIN'); await cli.query('SELECT pg_advisory_xact_lock($1)', [LOCK]);
    const r = await registrarPreguntas(cli, lista, refs);
    await cli.query('COMMIT'); return r;
  } catch (e) { await cli.query('ROLLBACK').catch(() => {}); throw e; } finally { cli.release(); }
}
