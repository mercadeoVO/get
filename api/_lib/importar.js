// Importador de leads para la web (port de la acción «import» de app/leads_importer.php, versión por lotes).
// Parte pura: convierte filas de una hoja en leads + respuestas (sin escribir). La escritura va en importar_db.js.
import {
  detectColType, normalizeLeadId, normalizeBool, normalizeEstrato, normalizePhone, normalizeRangoEdad,
  normalizeAfiliacion, normalizeNivelEducativo, normalizeSexo, sexoDesdeAdset, normalizeGeoStr, esTextoRangoEdad,
} from './importar_norm.js';
import { reconcileLeadGeo, resolveGeoId, resolverGrupoEstimacion, autoParseLeadGeo } from './importar_geo.js';
import { randomBytes } from 'node:crypto';
import { serieAFecha } from './xlsx.js';

const vacio = (v) => v === null || v === undefined || v === '' || v === '0' || v === 0;
const LEAD_KEYS = ['id', 'created_time', 'ad_id', 'ad_name', 'adset_id', 'adset_name', 'campaign_id', 'campaign_name', 'form_id', 'form_name',
  'is_organic', 'platform', 'nombre', 'email', 'telefono', 'sexo', 'rango_edad', 'estrato', 'afiliacion_politica', 'nivel_educativo',
  'geo_departamento', 'subregion', 'municipio', 'zona', 'comuna_localidad', 'barrio', 'id_geo'];

/** created_time válido para Postgres: texto ISO-8601 o serie numérica de Excel; cualquier otra cosa → null. */
export function fechaHora(val) {
  if (val === null || val === undefined) return null;
  const t = String(val).trim(); if (t === '') return null;
  if (/^\d{4,6}(\.\d+)?$/.test(t) && Number(t) > 20000 && Number(t) < 80000) return serieAFecha(Number(t));
  const m = t.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/);
  if (!m) return null;
  const [, y, mo, d, h = '00', mi = '00', se = '00', tz] = m;
  if (+mo < 1 || +mo > 12 || +d < 1 || +d > 31 || +h > 23 || +mi > 59 || +se > 59) return null;
  void tz;   // la hora se guarda tal como viene (MariaDB DATETIME tampoco convierte la zona)
  return `${y}-${mo}-${d} ${h}:${mi}:${se}`;
}

/** Clave del diccionario de nombres de pila: solo letras A-Z sin tildes. */
const claveNombrePila = (s) => normalizeGeoStr(s).replace(/[^A-Z]/g, '');

export function sexoPorNombre(nombre, dic) {
  if (nombre === null || nombre === undefined || String(nombre).trim() === '' || !dic) return null;
  const saltar = ['DE', 'DEL', 'LA', 'LAS', 'LOS', 'Y', 'SAN', 'SANTA'];
  let n = 0;
  for (const tok of String(nombre).trim().split(/\s+/)) {
    const k = claveNombrePila(tok);
    if (k.length < 2 || saltar.includes(k)) continue;
    if (dic.has(k)) return dic.get(k);
    if (++n >= 2) break;
  }
  return null;
}

/** Diccionario nombre de pila → sexo a partir de [{pn, sx, n}] (misma regla que el PHP: 3+ casos y ≥ 90 %). */
export function construirDiccionarioNombres(filas) {
  const cuenta = new Map();
  for (const r of filas) {
    const k = claveNombrePila(r.pn || ''); if (k.length < 2) continue;
    const c = cuenta.get(k) || {}; c[r.sx] = (c[r.sx] || 0) + Number(r.n); cuenta.set(k, c);
  }
  const dic = new Map();
  for (const [k, c] of cuenta) {
    const h = c.hombre || 0, m = c.mujer || 0, t = h + m;
    if (t >= 3 && Math.max(h, m) / t >= 0.9) dic.set(k, h > m ? 'Hombre' : 'Mujer');
  }
  return dic;
}

const CAMPOS_REGLA = ['nombre', 'email', 'telefono', 'sexo', 'rango_edad', 'estrato', 'afiliacion_politica', 'nivel_educativo',
  'geo_departamento', 'subregion', 'municipio', 'zona', 'comuna_localidad', 'barrio'];

/** Reglas de extracción desde campaign/adset/ad names: {from, delimiter, position, target}. Igual que el PHP. */
export function aplicarReglas(lead, reglas) {
  for (const r of reglas || []) {
    const src = r.from ?? '', delim = r.delimiter ?? '_', pos = parseInt(r.position ?? 0, 10), target = r.target ?? '';
    if (!src || !target || !CAMPOS_REGLA.includes(target)) continue;
    const srcVal = lead[src] ?? '';
    if (vacio(srcVal) || !vacio(lead[target])) continue;
    const parts = String(srcVal).split(delim).map((x) => x.trim());
    let ex = '';
    if (pos < 0) {
      if (target === 'sexo' || target === 'rango_edad') for (const p of parts) if (target === 'sexo' ? normalizeSexo(p) !== null : esTextoRangoEdad(p)) { ex = p; break; }
    } else ex = parts[pos] ?? '';
    if (ex === '') continue;
    switch (target) {
      case 'estrato': { const m = ex.match(/^\D*(\d)\D*$/); if (m) lead.estrato = parseInt(m[1], 10); break; }
      case 'rango_edad': { const ra = esTextoRangoEdad(ex) ? normalizeRangoEdad(ex) : null; if (ra !== null) lead[target] = ra; break; }
      case 'telefono': lead[target] = normalizePhone(ex); break;
      case 'nivel_educativo': { const v = normalizeNivelEducativo(ex); if (v !== null) lead[target] = v; break; }
      case 'afiliacion_politica': { const v = normalizeAfiliacion(ex); if (v !== null) lead[target] = v; break; }
      case 'sexo': { const v = normalizeSexo(ex); if (v !== null) lead[target] = v; break; }
      default: lead[target] = ex;
    }
  }
}

/** Tipos de columna de una hoja (auto-detección; la columna 0 es el id si ninguna lo es). */
export function tiposDeColumna(encabezados) {
  const tipos = [];
  let hayId = false;
  encabezados.forEach((h, i) => {
    const hl = h !== null && h !== undefined ? String(h).trim().toLowerCase() : '';
    if (hl === 'lead_status' || hl === 'retailer_item_id') { tipos[i] = '__skip'; return; }
    const hs = h !== null && h !== undefined && String(h).trim() !== '' ? String(h) : null;
    tipos[i] = hs ? detectColType(hs) : '__skip';
    if (tipos[i] === 'lead_id') hayId = true;
  });
  if (!hayId) tipos[0] = 'lead_id';
  return tipos;
}

export function normalizarPregunta(preg) {
  let p = String(preg).trim().replaceAll('_', ' ').replace(/\s{2,}/gu, ' ').replace(/^(\d+\.\s+)+/u, '');
  return p === '' ? preg : p;
}
export const normalizarRespuesta = (r) => String(r ?? '').replaceAll('_', ' ').trim().replace(/\s{2,}/gu, ' ');

/**
 * Convierte filas en leads. `ctx` = { geo, dicNombres, tipoImport }. No toca la base.
 * Devuelve { leads: [{lead, eav}], proc, nullMeta, dupFile, sexoCnt, enriched }.
 */
export function construirLeads(encabezados, filas, tipos, ctx) {
  const out = []; const visto = new Set(); const vistoEmail = new Set();
  let proc = 0, nullMeta = 0, dupFile = 0, enriched = 0;
  const sexoCnt = { archivo: 0, regla: 0, adset: 0, inferido: 0, completados: 0 };
  for (const cells of filas) {
    if (!cells.some((v) => v !== null && String(v) !== '')) continue;
    proc++;
    const lead = Object.fromEntries(LEAD_KEYS.map((k) => [k, null])); lead.is_organic = 0;
    const eav = new Map();
    cells.forEach((val, i) => {
      const tipo = tipos[i] ?? '__skip';
      if (tipo === '__skip') return;
      const hEav = () => { const h2 = encabezados[i] ?? `col_${i}`; if (h2 !== null && String(h2).trim() !== '') eav.set(String(h2), val !== null && val !== undefined ? String(val).trim() : null); };
      if (tipo === '__eav') return hEav();
      if (tipo === 'lead_id') lead.id = normalizeLeadId(val);
      else if (tipo === 'is_organic') lead.is_organic = normalizeBool(val);
      else if (tipo === 'estrato') lead.estrato = normalizeEstrato(val);
      else if (tipo === 'created_time') lead.created_time = fechaHora(val);
      else if (tipo === 'telefono') lead.telefono = normalizePhone(val !== null ? String(val).trim() : null);
      else if (tipo === 'rango_edad') lead.rango_edad = normalizeRangoEdad(val !== null ? String(val).trim() : null);
      else if (tipo === 'afiliacion_politica') { if (vacio(lead.afiliacion_politica)) lead.afiliacion_politica = normalizeAfiliacion(val !== null ? String(val) : null); }
      else if (tipo === 'nivel_educativo') { if (vacio(lead.nivel_educativo)) lead.nivel_educativo = normalizeNivelEducativo(val !== null ? String(val) : null); }
      else if (Object.hasOwn(lead, tipo)) { if (vacio(lead[tipo])) lead[tipo] = val !== null && val !== undefined ? String(val).trim() : null; }
      else hEav();
    });

    lead._sexo_origen = null;
    lead.sexo = normalizeSexo(String(lead.sexo ?? ''));
    if (lead.sexo !== null) lead._sexo_origen = 'archivo';
    aplicarReglas(lead, ctx.extracciones);
    if (!vacio(lead.sexo) && lead._sexo_origen === null) lead._sexo_origen = 'regla';
    if (vacio(lead.sexo)) {   // completarSexoLead: adset, y como último recurso el nombre de pila
      let sx = sexoDesdeAdset(lead.adset_name);
      if (sx !== null) { lead.sexo = sx; lead._sexo_origen = 'adset'; }
      else if ((sx = sexoPorNombre(lead.nombre, ctx.dicNombres)) !== null) { lead.sexo = sx; lead._sexo_origen = 'inferido'; }
    }
    if (lead._sexo_origen) sexoCnt[lead._sexo_origen]++;

    // Municipio por defecto de la hoja (el que se elige al importar): solo rellena filas sin municipio propio.
    const gd = ctx.mpioDefault;
    if (gd && gd.id && vacio(lead.municipio)) {
      lead.municipio = String(gd.nombre ?? ''); lead._mpio_id = String(gd.id);
      if (vacio(lead.geo_departamento) && gd.departamento) lead.geo_departamento = String(gd.departamento);
    }
    if (reconcileLeadGeo(ctx.geo, lead)) enriched++;
    // Extracción automática desde el nombre del adset/campaña (niveles elegidos en ctx.autoGeo)
    if (ctx.autoGeo?.levels?.length && autoParseLeadGeo(ctx.geo, lead, ctx.autoGeo.levels, ctx.autoGeo.source || 'adset_name')) {
      enriched++; reconcileLeadGeo(ctx.geo, lead);
    }
    lead.id_geo = resolveGeoId(ctx.geo, lead);
    lead.grupo_estimacion = resolverGrupoEstimacion(ctx.geo, lead);

    if (vacio(lead.id)) {
      const em = String(lead.email ?? '').trim();
      if (em !== '') {
        if (vistoEmail.has(em)) { dupFile++; continue; }
        lead._email_check = true;   // se confirma contra la base en el lote
        vistoEmail.add(em);
      }
      lead.id = 'gen_' + randomBytes(8).toString('hex');
    }
    if (visto.has(lead.id)) { dupFile++; continue; }
    visto.add(lead.id);
    if (ctx.tipoImport !== 'electoral' && vacio(lead.ad_id) && vacio(lead.adset_id) && vacio(lead.campaign_id) && vacio(lead.form_id)) { nullMeta++; continue; }
    out.push({ lead, eav });
  }
  return { leads: out, proc, nullMeta, dupFile, sexoCnt, enriched };
}
