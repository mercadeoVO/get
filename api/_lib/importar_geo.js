// Resolución geográfica del importador (port de app/leads_importer.php: resolveGeoId, reconcileLeadGeo,
// aplicarAliasUbicacionAntioquia, resolverGrupoEstimacion y los lookups sobre c98_geo).
// Las dimensiones (≈6.000 filas) se cargan una vez en memoria: no hay una consulta por lead.
import { query } from './db.js';
import { normalizeGeoStr, normalizeSexo, normalizeRangoEdad } from './importar_norm.js';

const GEO_MPIO_ALIASES = {
  'MEDELLIN': ['Medellín', 'Antioquia', 'Valle de Aburrá'], 'CALI': ['Santiago de Cali', 'Valle del Cauca', null],
  'SANTIAGO DE CALI': ['Santiago de Cali', 'Valle del Cauca', null], 'CUCUTA': ['Cúcuta', 'Norte de Santander', null],
  'SAN JOSE DE CUCUTA': ['Cúcuta', 'Norte de Santander', null], 'BOGOTA': ['Bogotá D.C.', 'Bogotá D.C.', 'Bogotá D.C.'],
  'BOGOTA DC': ['Bogotá D.C.', 'Bogotá D.C.', 'Bogotá D.C.'], 'BOGOTA D.C.': ['Bogotá D.C.', 'Bogotá D.C.', 'Bogotá D.C.'],
  'BARRANQUILLA': ['Barranquilla', 'Atlántico', null], 'CARTAGENA': ['Cartagena de Indias', 'Bolívar', null],
  'CARTAGENA DE INDIAS': ['Cartagena de Indias', 'Bolívar', null], 'IBAGUE': ['Ibagué', 'Tolima', null],
  'MANIZALES': ['Manizales', 'Caldas', null], 'MANIZALEZ': ['Manizales', 'Caldas', null], 'PEREIRA': ['Pereira', 'Risaralda', null],
  'BUCARAMANGA': ['Bucaramanga', 'Santander', null], 'POPAYAN': ['Popayán', 'Cauca', null], 'NEIVA': ['Neiva', 'Huila', null],
  'RIOHACHA': ['Riohacha', 'La Guajira', null], 'RIOACHA': ['Riohacha', 'La Guajira', null], 'SANTA MARTA': ['Santa Marta', 'Magdalena', null],
  'VALLEDUPAR': ['Valledupar', 'Cesar', null], 'MONTERIA': ['Montería', 'Córdoba', null], 'SINCELEJO': ['Sincelejo', 'Sucre', null],
  'VILLAVICENCIO': ['Villavicencio', 'Meta', null], 'ARMENIA': ['Armenia', 'Quindío', null], 'PASTO': ['Pasto', 'Nariño', null],
  'TUNJA': ['Tunja', 'Boyacá', null], 'FLORENCIA': ['Florencia', 'Caquetá', null], 'YOPAL': ['Yopal', 'Casanare', null],
  'ARAUCA': ['Arauca', 'Arauca', null],
  'SAN ANDRES': ['San Andrés', 'Archipiélago de San Andrés, Providencia y Santa Catalina', null],
  'SAN ANDRES ISLAS': ['San Andrés', 'Archipiélago de San Andrés, Providencia y Santa Catalina', null],
  'LETICIA': ['Leticia', 'Amazonas', null], 'MOCOA': ['Mocoa', 'Putumayo', null],
  'BELLO': ['Bello', 'Antioquia', 'Valle de Aburrá'], 'ENVIGADO': ['Envigado', 'Antioquia', 'Valle de Aburrá'],
  'ITAGUI': ['Itagüí', 'Antioquia', 'Valle de Aburrá'], 'SABANETA': ['Sabaneta', 'Antioquia', 'Valle de Aburrá'],
  'LA ESTRELLA': ['La Estrella', 'Antioquia', 'Valle de Aburrá'],
};
const ALIAS_UBICACION_ANT = {
  MEDCENTRO: { mpio: 'Medellín' }, MEDNORTE: { mpio: 'Medellín' }, MEDSUR: { mpio: 'Medellín' }, AMVANOMED: { grupo: '05S07X' },
  ORIENTE: { grupo: '05S01' }, OCCIDENTE: { grupo: '05S02' }, SUROESTE: { grupo: '05S03' }, NORDESTE: { grupo: '05S04' },
  NORTE: { grupo: '05S05' }, URABA: { grupo: '05S06' }, BAJOCAUCA: { grupo: '05S08' }, MAGMEDIO: { grupo: '05S09' }, MAGDALENAMEDIO: { grupo: '05S09' },
};

const vacio = (v) => v === null || v === undefined || v === '' || v === '0' || v === 0;   // empty() de PHP
const txt = (v) => (v === null || v === undefined ? '' : String(v));
const N = (v) => (v === null || v === undefined ? '' : normalizeGeoStr(v));

let _dims = null;
export async function cargarGeo(forzar = false) {
  if (_dims && !forzar) return _dims;
  const [dep, mun, sub, zon, com, bar] = await Promise.all([
    query('SELECT id, nombre FROM c98_geo.dim_departamento ORDER BY id'),
    query('SELECT id, nombre, abreviatura, id_departamento, id_subregion FROM c98_geo.dim_municipio ORDER BY id'),
    query('SELECT id, nombre, id_departamento FROM c98_geo.dim_subregion ORDER BY id'),
    query('SELECT id, nombre, id_municipio FROM c98_geo.dim_zona ORDER BY id'),
    query('SELECT id, nombre, codigo_local, id_zona FROM c98_geo.dim_comuna ORDER BY id'),
    query('SELECT id, nombre, id_comuna FROM c98_geo.dim_barrio ORDER BY id'),
  ]);
  const d = { dep, mun, sub, zon, com, bar };
  d.depPorId = new Map(dep.map((x) => [x.id, x]));
  d.subPorId = new Map(sub.map((x) => [x.id, x]));
  d.munPorId = new Map(mun.map((x) => [x.id, x]));
  d.zonPorId = new Map(zon.map((x) => [x.id, x]));
  d.comPorId = new Map(com.map((x) => [x.id, x]));
  for (const m of mun) { m._n = N(m.nombre); m._a = m.abreviatura ? N(m.abreviatura) : null; }
  for (const x of dep) x._n = N(x.nombre);
  for (const x of sub) x._n = N(x.nombre);
  for (const x of zon) x._n = N(x.nombre);
  for (const x of com) { x._n = N(x.nombre); x.zona = d.zonPorId.get(x.id_zona); x.mpio = x.zona ? d.munPorId.get(x.zona.id_municipio) : null; }
  for (const x of bar) { x._n = N(x.nombre); x.comuna = d.comPorId.get(x.id_comuna); x.mpio = x.comuna?.mpio || null; }
  _dims = d;
  return d;
}

const lenOk = (s, min) => [...String(s).trim()].length >= min;
const mpioPorNombre = (g, n) => g.mun.find((m) => m._n === n || (m._a !== null && m._a === n)) || null;
const infoMpio = (g, m, zona = null) => ({
  nom_mpio: m.nombre, nom_dpto: g.depPorId.get(m.id_departamento)?.nombre ?? null,
  nom_subregion: m.id_subregion ? g.subPorId.get(m.id_subregion)?.nombre ?? null : null, nom_zona: zona,
});

function lookupGeoByName(g, name) { if (!lenOk(name, 3)) return null; const m = mpioPorNombre(g, N(name)); return m ? infoMpio(g, m) : null; }
function lookupComunaSinMpio(g, nom) {
  if (!lenOk(nom, 2)) return null; const q = N(nom);
  const c = g.com.find((x) => x.mpio && x._n.includes(q)); if (!c) return null;
  const i = infoMpio(g, c.mpio); return { nom_comuna: c.nombre, ...i };
}
function geoNameIsUnique(g, tipo, name) {
  if (!lenOk(name, 3)) return false; const q = N(name); const set = new Set();
  if (tipo === 'b') { for (const b of g.bar) if (b.mpio && b._n.includes(q)) set.add(b.mpio.id); }
  else for (const c of g.com) if (c.mpio && c._n.includes(q)) set.add(c.mpio.id);
  return set.size === 1;
}
function lookupBarrioByName(g, name) {
  if (!lenOk(name, 3)) return null; const q = N(name);
  const b = g.bar.find((x) => x.mpio && x.comuna?.zona && x._n.includes(q)); if (!b) return null;
  return { ...infoMpio(g, b.mpio, b.comuna.zona.nombre), nom_comuna: b.comuna.nombre };
}
function lookupSubregionByName(g, name) {
  if (!lenOk(name, 3)) return null; const s = g.sub.find((x) => x._n === N(name)); if (!s) return null;
  return { nom_subregion: s.nombre, nom_dpto: s.id_departamento ? g.depPorId.get(s.id_departamento)?.nombre ?? null : null };
}
function lookupDepartamentoByName(g, name) {
  if (!lenOk(name, 3)) return null; const q = N(name);
  const d = g.dep.find((x) => x._n === q) || g.dep.find((x) => x._n.includes(q));
  return d ? { id_dpto: d.id, nom_dpto: d.nombre } : null;
}

export function aplicarAliasUbicacionAntioquia(lead) {
  const sub = txt(lead.subregion).trim();
  if (sub === '' || txt(lead.municipio).trim() !== '') return false;
  const dpto = N(txt(lead.geo_departamento));
  if (dpto !== '' && dpto !== 'ANTIOQUIA') return false;
  const alias = ALIAS_UBICACION_ANT[normalizeGeoStr(sub).replace(/[^A-Z]/g, '')];
  if (!alias) return false;
  lead.geo_departamento = 'Antioquia';
  if (alias.mpio) lead.municipio = alias.mpio; else lead._grupo_est = alias.grupo;
  lead.subregion = null;
  return true;
}

export function reconcileLeadGeo(g, lead) {
  let enriched = false;
  if (aplicarAliasUbicacionAntioquia(lead)) enriched = true;
  if (!vacio(lead.subregion)) {
    const al = GEO_MPIO_ALIASES[N(lead.subregion)];
    if (al) {
      const actual = N(txt(lead.municipio)), match = normalizeGeoStr(al[0]);
      if (vacio(lead.municipio) || actual === match) {
        lead.municipio = lead.municipio || al[0]; lead.geo_departamento = lead.geo_departamento || al[1];
        lead.subregion = al[2] ?? null; enriched = true;
      }
    } else {
      const m = lookupGeoByName(g, lead.subregion);
      if (m && m.nom_mpio) {
        const actual = txt(lead.municipio).trim().toUpperCase(), match = m.nom_mpio.trim().toUpperCase();
        if (vacio(lead.municipio) || actual === match) {
          lead.municipio = lead.municipio || m.nom_mpio; lead.geo_departamento = lead.geo_departamento || m.nom_dpto;
          lead.subregion = m.nom_subregion || null; lead.zona = lead.zona || m.nom_zona; enriched = true;
        }
      }
    }
  }
  if (!vacio(lead.barrio) && vacio(lead.municipio)) {
    const b = geoNameIsUnique(g, 'b', lead.barrio) ? lookupBarrioByName(g, lead.barrio) : null;
    if (b) {
      lead.municipio = lead.municipio || b.nom_mpio; lead.subregion = lead.subregion || b.nom_subregion;
      lead.geo_departamento = lead.geo_departamento || b.nom_dpto; lead.zona = lead.zona || b.nom_zona;
      lead.comuna_localidad = lead.comuna_localidad || b.nom_comuna; enriched = true;
    }
  }
  if (!vacio(lead.comuna_localidad) && vacio(lead.municipio)) {
    const c = geoNameIsUnique(g, 'c', lead.comuna_localidad) ? lookupComunaSinMpio(g, lead.comuna_localidad) : null;
    if (c) {
      lead.municipio = lead.municipio || c.nom_mpio; lead.subregion = lead.subregion || c.nom_subregion;
      lead.geo_departamento = lead.geo_departamento || c.nom_dpto; enriched = true;
    }
  }
  if (!vacio(lead.municipio) && (vacio(lead.geo_departamento) || vacio(lead.subregion))) {
    const a = GEO_MPIO_ALIASES[N(lead.municipio)];
    if (a) {
      if (lead.municipio !== a[0]) { lead.municipio = a[0]; enriched = true; }
      if (vacio(lead.geo_departamento) && a[1]) { lead.geo_departamento = a[1]; enriched = true; }
      if (vacio(lead.subregion) && a[2]) { lead.subregion = a[2]; enriched = true; }
    } else {
      const m = lookupGeoByName(g, lead.municipio);
      if (m) {
        if (vacio(lead.geo_departamento) && m.nom_dpto) { lead.geo_departamento = m.nom_dpto; enriched = true; }
        if (vacio(lead.subregion) && m.nom_subregion) { lead.subregion = m.nom_subregion; enriched = true; }
      }
    }
  }
  if (!vacio(lead.subregion) && vacio(lead.geo_departamento)) {
    const s = lookupSubregionByName(g, lead.subregion);
    if (s && s.nom_dpto) { lead.geo_departamento = s.nom_dpto; enriched = true; }
  }
  return enriched;
}

export function resolveGeoId(g, lead) {
  const barrio = txt(lead.barrio).trim(), zona = txt(lead.zona).trim(), comuna = txt(lead.comuna_localidad).trim();
  let mpio = txt(lead.municipio).trim();
  const mpioId = txt(lead._mpio_id).trim();
  if (mpio !== '' && /localidad/i.test(mpio)) mpio = 'Bogota';
  const mNorm = normalizeGeoStr(mpio);
  const hasMpio = mpio !== '' || mpioId !== '';
  const mOk = (m) => (m ? (mpioId !== '' ? m.id === mpioId : m._n === mNorm || (m._a !== null && m._a === mNorm)) : false);
  if (barrio !== '' && hasMpio) {
    const q = normalizeGeoStr(barrio); const b = g.bar.find((x) => x._n === q && mOk(x.mpio)); if (b) return b.id;
  }
  if (comuna !== '' && hasMpio) {
    const c = normalizeGeoStr(comuna); const mc = c.match(/^(?:C|COMUNA\s*)?\s*0*(\d{1,3})$/);
    const cand = g.com.filter((x) => mOk(x.mpio) && (x._n === c || (mc && x.codigo_local === mc[1])));
    if (cand.length) { cand.sort((a, b) => Number(b._n === c) - Number(a._n === c)); return cand[0].id; }
  }
  if (zona !== '' && hasMpio) {
    const q = normalizeGeoStr(zona); const z = g.zon.find((x) => x._n === q && mOk(g.munPorId.get(x.id_municipio))); if (z) return z.id;
  }
  if (mpioId !== '') { const m = g.munPorId.get(mpioId); if (m) return m.id; }
  if (mpio !== '') { const m = mpioPorNombre(g, mNorm); if (m) return m.id; }
  const dptoTxt = txt(lead.geo_departamento).trim();
  if (dptoTxt !== '') { const d = lookupDepartamentoByName(g, dptoTxt); if (d) return d.id_dpto; }
  return null;
}

function subregionIdPorNombre(g, name, dptoTxt) {
  if (!lenOk(name, 3)) return null;
  let filas = g.sub.filter((x) => x._n === N(name));
  if (dptoTxt !== '' && filas.length > 1) {
    const d = lookupDepartamentoByName(g, dptoTxt);
    if (d) filas = filas.filter((f) => f.id_departamento === d.id_dpto);
  }
  return filas.length === 1 ? filas[0].id : null;
}

export function resolverGrupoEstimacion(g, lead) {
  if (txt(lead.id_geo).length >= 5) return null;
  if (!vacio(lead._grupo_est)) return String(lead._grupo_est);
  const sub = txt(lead.subregion).trim();
  return sub !== '' ? subregionIdPorNombre(g, sub, txt(lead.geo_departamento).trim()) : null;
}

// ── Extracción desde adset_name / campaign_name (opt-in en el wizard del PHP) ─────────────────────
const GEO_ZONAS = ['NORTE', 'SUR', 'ORIENTE', 'OCCIDENTE', 'OCCIDENTAL', 'ORIENTAL', 'CENTRO', 'NOROCCIDENTE', 'NORORIENTE', 'SUROCCIDENTE',
  'SURORIENTE', 'CENTRORIENTE', 'CENTROCCIDENTE', 'LADERA', 'PACIFICO'];
const titulo = (s) => s.toLowerCase().replace(/(^|[^\p{L}\p{N}])(\p{L})/gu, (m, a, b) => a + b.toUpperCase());

function lookupComunaConMpio(g, nomComuna, nomMpio) {
  if (!lenOk(nomComuna, 2)) return null; const qc = N(nomComuna), qm = N(nomMpio);
  const c = g.com.find((x) => x.mpio && x._n.includes(qc) && (x.mpio._n.includes(qm) || (x.mpio._a !== null && x.mpio._a.includes(qm))));
  return c ? { nom_comuna: c.nombre } : null;
}
function lookupBarrioScoped(g, nomBarrio, nomMpio) {
  if (!lenOk(nomBarrio, 3)) return null; const qb = N(nomBarrio), qm = N(nomMpio);
  const b = g.bar.find((x) => x.mpio && x.comuna?.zona && x._n.includes(qb) && (x.mpio._n.includes(qm) || (x.mpio._a !== null && x.mpio._a.includes(qm))));
  return b ? { nom_barrio: b.nombre } : null;
}

export function parseAdsetForGeo(g, s) {
  const result = {};
  let m = s.match(/\(([^)]+)\)/);
  if (m) {
    const city = m[1].trim();
    if (normalizeGeoStr(city) !== 'SC') { const geo = lookupGeoByName(g, city); if (geo) result._geo = geo; }
  }
  if (!result._geo?.nom_dpto) {
    const md = s.match(/^[^-]+-([^(]+)\(/);
    if (md) {
      const cand = md[1].replaceAll('_', ' ').trim();
      if ([...cand].length >= 3) {
        const d = lookupDepartamentoByName(g, cand);
        if (d) result._geo = { ...(result._geo ? {} : { nom_mpio: null, nom_subregion: null, nom_zona: null }), ...(result._geo || {}), nom_dpto: d.nom_dpto };
      }
    }
  }
  if ((m = s.match(/(?<!\d)(\d{2,3})\s*(?:a|-)\s*\d{2,3}\+?(?!\d)/i))) { const ag = normalizeRangoEdad(m[0]); if (ag) result.rango_edad = ag; }
  else if ((m = s.match(/(?<!\d)(\d{2,3})\+/i))) { const ag = normalizeRangoEdad(m[0]); if (ag) result.rango_edad = ag; }

  const parts = s.split(/[_\-\/\s]+/).filter(Boolean);
  for (let part of parts) {
    part = part.replace(/\([^)]*\)/g, '').trim();
    if (!part || part === '0') continue;
    if (/^\d{5,}$/.test(part)) continue;
    if (result.sexo === undefined) { const sx = normalizeSexo(part); if (sx) { result.sexo = sx; continue; } }
    if (result.zona === undefined) {
      const pn = normalizeGeoStr(part);
      if (GEO_ZONAS.includes(pn)) { result.zona = titulo(pn); continue; }
    }
    if (!result._geo && [...part].length >= 4 && !/^\d/.test(part)) { const geo = lookupGeoByName(g, part); if (geo) result._geo = geo; }
  }
  const nomMpio = result._geo?.nom_mpio ?? null;
  if (nomMpio) {
    for (let part of parts) {
      part = part.replace(/\([^)]*\)/g, '').trim();
      if ([...part].length < 3) continue;
      if (result.comuna_localidad === undefined) { const c = lookupComunaConMpio(g, part, nomMpio); if (c) { result.comuna_localidad = c.nom_comuna; continue; } }
      if (result.barrio === undefined) { const b = lookupBarrioScoped(g, part, nomMpio); if (b) result.barrio = b.nom_barrio; }
    }
  }
  return result;
}

export function autoParseLeadGeo(g, lead, levels, source) {
  if (!levels?.length) return false;
  const srcVal = txt(lead[source]).trim(); if (srcVal === '') return false;
  let enriched = false; const p = parseAdsetForGeo(g, srcVal);
  if (p._geo) {
    const geo = p._geo;
    if (levels.includes('municipio') && vacio(lead.municipio) && geo.nom_mpio) { lead.municipio = geo.nom_mpio; enriched = true; }
    if (levels.includes('subregion') && vacio(lead.subregion) && geo.nom_subregion) { lead.subregion = geo.nom_subregion; enriched = true; }
    if (levels.includes('geo_departamento') && vacio(lead.geo_departamento) && geo.nom_dpto) { lead.geo_departamento = geo.nom_dpto; enriched = true; }
  }
  if (levels.includes('zona') && vacio(lead.zona) && p.zona !== undefined) { lead.zona = p.zona; enriched = true; }
  if (levels.includes('comuna_localidad') && vacio(lead.comuna_localidad) && p.comuna_localidad !== undefined) { lead.comuna_localidad = p.comuna_localidad; enriched = true; }
  if (levels.includes('barrio') && vacio(lead.barrio) && p.barrio !== undefined) { lead.barrio = p.barrio; enriched = true; }
  if (vacio(lead.sexo) && p.sexo !== undefined) { lead.sexo = p.sexo; enriched = true; }
  if (vacio(lead.rango_edad) && p.rango_edad !== undefined) { lead.rango_edad = p.rango_edad; enriched = true; }
  return enriched;
}
