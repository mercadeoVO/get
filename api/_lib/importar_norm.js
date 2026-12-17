// Normalizadores y detección de columnas del importador de leads (port 1:1 de app/leads_importer.php).
// Funciones puras, sin acceso a base de datos. Mantener sincronizado con el PHP.

const ACENTOS = { á: 'a', é: 'e', í: 'i', ó: 'o', ú: 'u', ü: 'u', ñ: 'n', à: 'a', è: 'e', ì: 'i', ò: 'o', ù: 'u', â: 'a', ê: 'e', î: 'i', ô: 'o', û: 'u' };
const ACENTOS_RE = new RegExp('[' + Object.keys(ACENTOS).join('') + ']', 'g');
const upperAscii = (s) => s.replace(/[a-z]/g, (c) => c.toUpperCase());
const lowerAscii = (s) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());
const strlen = (s) => Buffer.byteLength(s, 'utf8');   // strlen de PHP cuenta bytes

export function normalizeCol(col) {
  if (col === null || col === undefined || String(col).trim() === '') return '';
  let c = String(col).trim().toLowerCase().replace(ACENTOS_RE, (m) => ACENTOS[m]);
  c = c.replace(/[^a-z0-9 ]/gu, ' ');
  return c.replace(/\s+/g, ' ').trim();
}

const FIELD_MAP = {
  'id': 'lead_id', 'lead id': 'lead_id', 'created time': 'created_time',
  'ad id': 'ad_id', 'ad name': 'ad_name', 'adset id': 'adset_id', 'adset name': 'adset_name',
  'campaign id': 'campaign_id', 'campaign name': 'campaign_name', 'form id': 'form_id', 'form name': 'form_name',
  'is organic': 'is_organic', 'platform': 'platform',
  'full name': 'nombre', 'nombre completo': 'nombre', 'email': 'email', 'correo electronico': 'email',
  'telefono': 'telefono', 'phone': 'telefono', 'phone number': 'telefono',
  'cual es tu sexo': 'sexo', 'cual es su sexo': 'sexo', 'cual es tu genero': 'sexo', 'cual es su genero': 'sexo',
  'cual es tu edad': 'rango_edad', 'cual es su edad': 'rango_edad',
  'cual es tu estrato': 'estrato', 'cual es tu estrato socioeconomico': 'estrato', 'cual es su estrato': 'estrato', 'estrato socioeconomico': 'estrato',
  'afiliacion politica': 'afiliacion_politica', 'cual es tu afiliacion politica': 'afiliacion_politica', 'cual es su afiliacion politica': 'afiliacion_politica',
  'partido politico': 'afiliacion_politica', 'tendencia politica': 'afiliacion_politica', 'simpatia politica': 'afiliacion_politica',
  'departamento': 'geo_departamento', 'cual es tu departamento': 'geo_departamento', 'cual es su departamento': 'geo_departamento',
  'cual estu subregion': 'subregion', 'cual es tu subregion': 'subregion', 'cual es su subregion': 'subregion',
  'municipio': 'municipio', 'cual es tu municipio': 'municipio', 'cual es su municipio': 'municipio',
  'zona': 'zona', 'cual es tu zona': 'zona', 'cual es su zona': 'zona', 'cual es tu municipio zona': 'zona',
  'cual es tu municipio comuna': 'comuna_localidad', 'cual es su municipio comuna': 'comuna_localidad',
  'comuna': 'comuna_localidad', 'localidad': 'comuna_localidad', 'comuna localidad': 'comuna_localidad',
  'cual es tu comuna': 'comuna_localidad', 'cual es su comuna': 'comuna_localidad',
  'cual es tu barrio': 'barrio', 'cual es su barrio': 'barrio',
  'nivel educativo': 'nivel_educativo', 'nivel de educacion': 'nivel_educativo', 'nivel de estudio': 'nivel_educativo',
  'cual es tu nivel educativo': 'nivel_educativo', 'cual es su nivel educativo': 'nivel_educativo',
  'education level': 'nivel_educativo', 'educacion': 'nivel_educativo',
  'retailer item id': '__skip', 'lead status': '__skip',
};
const SOLO_EXACTO = { genero: 'sexo', gender: 'sexo', sexo: 'sexo', estrato: 'estrato' };
const ELECTORAL = {
  imagen_candidato: ['imagen positiva o negativa', 'imagen negativa o positiva', 'imagen favorable o desfavorable', 'opinion favorable o desfavorable', 'opinion positiva o negativa'],
  conocimiento_candidato: ['conoce o ha escuchado', 'ha escuchado hablar de', 'sabe quien es'],
  intencion_voto: ['por quien votaria', 'intencion de voto', 'si las elecciones fueran hoy'],
};

export function detectColType(col) {
  if (col === null || col === undefined || normalizeCol(col) === '') return '__skip';
  const norm = normalizeCol(col);
  if (Object.hasOwn(FIELD_MAP, norm)) return FIELD_MAP[norm];
  if (Object.hasOwn(SOLO_EXACTO, norm)) return SOLO_EXACTO[norm];
  for (const [patron, campo] of Object.entries(FIELD_MAP)) {
    if ([...patron].length <= 2) continue;
    if (norm.includes(patron)) return campo;
  }
  for (const [campo, pats] of Object.entries(ELECTORAL)) for (const p of pats) if (norm.includes(p)) return campo;
  return '__eav';
}

export function normalizeLeadId(val) {
  if (val === null || val === undefined) return null;
  let v = String(val).trim();
  if (v === '' || v === '0') return null;
  v = v.replace(/^[a-z]+:/i, '').replace(/\.0+$/, '').trim();
  return v !== '' ? Buffer.from(v, 'utf8').subarray(0, 64).toString('utf8').replace(/\uFFFD$/, '') : null;
}

export function normalizeBool(val) {
  if (typeof val === 'boolean') return val ? 1 : 0;
  return ['1', 'true', 'yes'].includes(String(val ?? '').toLowerCase()) ? 1 : 0;
}

export function normalizeGeoStr(s) {
  const m = { á: 'a', é: 'e', í: 'i', ó: 'o', ú: 'u', ü: 'u', ñ: 'n', Á: 'A', É: 'E', Í: 'I', Ó: 'O', Ú: 'U', Ü: 'U', Ñ: 'N' };
  return upperAscii(String(s).trim().replace(/[áéíóúüñÁÉÍÓÚÜÑ]/g, (c) => m[c]));
}

function levenshtein(a, b) {
  const m = a.length, n = b.length; if (!m) return n; if (!n) return m;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[n];
}

export function normalizeSexo(val) {
  if (val === null || val === undefined || String(val).trim() === '') return null;
  const v = normalizeGeoStr(val);
  if (['HOMBRE', 'HOMBRES', 'H', 'MALE', 'MASCULINO', 'MASC'].includes(v)) return 'Hombre';
  if (['MUJER', 'MUJERES', 'M', 'F', 'FEMALE', 'FEMENINO', 'FEM', 'W'].includes(v)) return 'Mujer';
  const txt = lowerAscii(v.replace(/[^A-Z]+/g, ' ').trim());
  if (txt === '') return null;
  if (['h', 'hombre', 'hombres', 'male', 'masculino', 'masc'].includes(txt)) return 'Hombre';
  if (['m', 'f', 'w', 'mujer', 'mujeres', 'female', 'femenino', 'fem'].includes(txt)) return 'Mujer';
  const toks = txt.split(' ');
  const junto = txt.replaceAll(' ', '');
  let fem = false, mas = false;
  for (const k of ['femen', 'femin', 'female', 'mujer', 'hembra', 'woman', 'women', 'fenen', 'fenin', 'femm', 'muier', 'famale', 'famele', 'femele']) if (junto.includes(k)) { fem = true; break; }
  for (const k of ['masculin', 'hombre', 'varon', 'macho', 'masc']) if (junto.includes(k)) { mas = true; break; }
  if (toks.length > 1) toks.push(junto);
  for (const t of toks) {
    const n = t.length;
    if (['male', 'man', 'men', 'hom', 'home'].includes(t)) mas = true;
    if (['fem', 'fema', 'femal', 'feme', 'femy', 'femae'].includes(t)) fem = true;
    if (n >= 7 && n <= 12 && levenshtein(t, 'masculino') <= 2) mas = true;
    if (n >= 4 && n <= 7 && levenshtein(t, 'hombre') <= 1) mas = true;
    if (n >= 6 && n <= 10 && (levenshtein(t, 'femenino') <= 2 || levenshtein(t, 'femenina') <= 2)) fem = true;
    if (n >= 4 && n <= 6 && levenshtein(t, 'mujer') <= 1) fem = true;
  }
  if (fem && !mas) return 'Mujer';
  if (mas && !fem) return 'Hombre';
  return null;
}

const quitaTildes = (s) => s.replace(/[áéíóúÁÉÍÓÚ]/g, (c) => ({ á: 'a', é: 'e', í: 'i', ó: 'o', ú: 'u', Á: 'a', É: 'e', Í: 'i', Ó: 'o', Ú: 'u' })[c]);
const MAPA_AFIL = {
  sin_afiliacion: 'sin_afiliacion', ninguna: 'sin_afiliacion', ninguno: 'sin_afiliacion', ns_nr: 'sin_afiliacion', no_sabe: 'sin_afiliacion',
  derecha: 'derecha', centro_derecha: 'centro_derecha', centro: 'centro', centro_izquierda: 'centro_izquierda', izquierda: 'izquierda',
  uribista: 'derecha', fiquista: 'derecha', petrista: 'izquierda',
  antiuribista: 'sin_afiliacion', antipetrista: 'sin_afiliacion', antifiquista: 'sin_afiliacion',
};
export function normalizeAfiliacion(val) {
  if (val === null || val === undefined || String(val).trim() === '') return null;
  let s = lowerAscii(quitaTildes(String(val).trim()));
  s = s.replace(/[\s\-]+/g, '_').replace(/^_+|_+$/g, '').replace(/^de_/, '');
  return Object.hasOwn(MAPA_AFIL, s) ? MAPA_AFIL[s] : null;
}

export function normalizeNivelEducativo(val) {
  if (val === null || val === undefined || String(val).trim() === '') return null;
  let s = lowerAscii(quitaTildes(String(val).trim()));
  s = s.replace(/[\s_\-]+/g, ' ').replace(/^[ .]+|[ .]+$/g, '');
  if (/no (ha )?termin/.test(s)) return s.includes('universidad') ? 'bachiller' : 'primaria';
  if (/tecnic|tecnolog/.test(s)) return 'tecnico/tecnologia';
  if (/universi|posgrado|postgrado|maestria|doctorad|especializ|profesional/.test(s)) return 'universitario';
  if (/bachiller|secundaria|media/.test(s)) return 'bachiller';
  if (/primaria|basica/.test(s)) return 'primaria';
  return null;
}

export function sexoDesdeAdset(adset) {
  if (adset === null || adset === undefined || String(adset).trim() === '') return null;
  const hallados = new Set();
  for (const parte of String(adset).split(/[_\-\/\s()]+/).filter(Boolean)) {
    if ([...parte].length > 9) continue;
    const sx = normalizeSexo(parte);
    if (sx !== null) hallados.add(sx);
  }
  return hallados.size === 1 ? [...hallados][0] : null;
}

export function esTextoRangoEdad(s) {
  return /(?<!\d)\d{2,3}\s*(?:a|-)\s*\d{2,3}\+?(?!\d)|(?<!\d)\d{2,3}\s*\+/i.test(s);
}

export function normalizeRangoEdad(val, anioActual = new Date().getFullYear()) {
  if (!val) return null;
  const s = String(val).trim().toLowerCase();
  if (['18a24', '25a34', '35a44', '45a65+'].includes(s)) return s;
  let m = s.match(/(?<!\d)(\d{2,3})\s*(?:a|-)\s*\d{2,3}\+?(?!\d)/i) || s.match(/(?<!\d)(\d{2,3})\s*\+/i);
  if (m) {
    const lo = parseInt(m[1], 10);
    if (lo >= 15 && lo <= 75) return lo < 25 ? '18a24' : lo < 35 ? '25a34' : lo < 45 ? '35a44' : '45a65+';
  }
  let nac = null;
  if ((m = s.match(/^(\d{4})-\d{2}-\d{2}/))) nac = +m[1];
  else if ((m = s.match(/\b\d{2}\/\d{2}\/(\d{4})\b/))) nac = +m[1];
  else if ((m = s.match(/^(\d{4})$/))) nac = +m[1];
  else if ((m = s.match(/\b((?:19|20)\d{2})\b/))) nac = +m[1];
  if (nac && nac >= 1920 && nac <= anioActual - 10) {
    const edad = anioActual - nac;
    return edad < 25 ? '18a24' : edad < 35 ? '25a34' : edad < 45 ? '35a44' : '45a65+';
  }
  return null;
}

export function normalizePhone(val) {
  if (val === null || val === undefined || String(val).trim() === '') return null;
  let s = String(val).trim().replace(/^[a-zA-Z]{1,4}\s*:\s*/, '').replace(/[\s()\-.]+/g, '');
  let d = s.replace(/[^\d]/g, '');
  if (!d) return null;
  if (d.length === 14 && d.startsWith('5757')) d = d.slice(2);
  if (d.length > 12 && d.startsWith('5757')) d = d.slice(2);
  const n = d.length;
  if (n === 12 && d.startsWith('57')) return d;
  if (n === 10 && (d.startsWith('3') || d.startsWith('6'))) return d;
  if (n === 7) return d;
  if (n === 11 && d.startsWith('573')) return d;
  if (n > 12) { const l10 = d.slice(-10); if (l10.startsWith('3') || l10.startsWith('6')) return '57' + l10; }
  if (n >= 8 && n <= 9) return d;
  return null;
}

/** Estrato: «3» o «Estrato 3» → 3; un rango como «2-3» es ambiguo y se omite (igual que el PHP). */
export function normalizeEstrato(val) {
  const ev = val !== null && val !== undefined ? String(val).trim() : '';
  if (ev !== '' && !Number.isNaN(Number(ev)) && /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(ev)) return Math.trunc(Number(ev));
  const m = ev.match(/^\D*([0-9])\D*$/u);
  return m ? parseInt(m[1], 10) : null;
}
