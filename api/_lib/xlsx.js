// Lector mínimo de .xlsx para la web: extrae el encabezado y UNA columna de una hoja, en streaming
// (hojas de 230 mil filas no caben enteras en memoria). Solo necesita fflate.
import { unzipSync, Unzip, UnzipInflate, strFromU8 } from 'fflate';

const ent = (s) => s.replace(/&(#x?[0-9a-fA-F]+|amp|lt|gt|quot|apos);/g, (m, g) => {
  if (g === 'amp') return '&'; if (g === 'lt') return '<'; if (g === 'gt') return '>'; if (g === 'quot') return '"'; if (g === 'apos') return "'";
  const n = g[1] === 'x' ? parseInt(g.slice(2), 16) : parseInt(g.slice(1), 10);
  return Number.isFinite(n) ? String.fromCodePoint(n) : m;
});
const colIdx = (letras) => { let n = 0; for (const c of letras) n = n * 26 + (c.charCodeAt(0) - 64); return n - 1; };
const textoDe = (xml) => { let t = ''; for (const m of xml.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)) t += m[1]; return ent(t); };

/** Resuelve el nombre de hoja → ruta del xml dentro del zip y carga las cadenas compartidas. */
function preparar(buffer, hoja) {
  const peq = unzipSync(new Uint8Array(buffer), {
    filter: (f) => f.name === 'xl/workbook.xml' || f.name === 'xl/_rels/workbook.xml.rels' || f.name === 'xl/sharedStrings.xml',
  });
  if (!peq['xl/workbook.xml']) throw new Error('El archivo no parece un .xlsx válido.');
  const wb = strFromU8(peq['xl/workbook.xml']);
  const rels = strFromU8(peq['xl/_rels/workbook.xml.rels'] || new Uint8Array());
  let rid = null; const nombres = [];
  for (const m of wb.matchAll(/<sheet\s[^>]*>/g)) {
    const nombre = ent((m[0].match(/\bname="([^"]*)"/) || [])[1] || '');
    nombres.push(nombre);
    if (nombre === hoja) rid = (m[0].match(/\br:id="([^"]*)"/) || [])[1];
  }
  if (!rid) throw new Error(`No existe la hoja «${hoja}». Hojas: ${nombres.join(', ')}`);
  let destino = null;
  for (const m of rels.matchAll(/<Relationship\s[^>]*>/g)) {
    if ((m[0].match(/\bId="([^"]*)"/) || [])[1] === rid) destino = (m[0].match(/\bTarget="([^"]*)"/) || [])[1];
  }
  if (!destino) throw new Error('No se encontró el contenido de la hoja.');
  const ruta = destino.startsWith('/') ? destino.slice(1) : 'xl/' + destino.replace(/^\.?\//, '');
  const compartidas = [];
  if (peq['xl/sharedStrings.xml']) {
    const xml = strFromU8(peq['xl/sharedStrings.xml']);
    for (const m of xml.matchAll(/<si>([\s\S]*?)<\/si>|<si\/>/g)) compartidas.push(m[1] ? textoDe(m[1]) : '');
  }
  return { ruta, compartidas };
}

function valorCelda(attrs, inner, compartidas) {
  if (inner === undefined || inner === null) return null;
  const t = (attrs.match(/\bt="([^"]*)"/) || [])[1];
  if (t === 'inlineStr') return textoDe(inner);
  const v = (inner.match(/<v>([\s\S]*?)<\/v>/) || [])[1];
  if (v === undefined) return null;
  if (t === 's') return compartidas[Number(v)] ?? null;
  if (t === 'str' || t === 'e') return ent(v);
  if (t === 'b') return v === '1' ? 'true' : 'false';
  return v; // número tal cual (los ids largos de Meta vienen como texto, no como número)
}

/**
 * Lee la hoja: devuelve { encabezados: string[], filas, valores(col) } donde `elegirColumna(encabezados)`
 * decide qué columna se extrae (índice base 0). Procesa fila a fila sin cargar todo el xml en memoria.
 */
export async function leerColumna(buffer, hoja, elegirColumna) {
  const { ruta, compartidas } = preparar(buffer, hoja);
  const dec = new TextDecoder('utf-8');
  let resto = '', encabezados = null, col = -1, filas = 0;
  const valores = [];

  let letraCol = '';
  const letrasDe = (i) => { let n = i + 1, s = ''; while (n > 0) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); } return s; };

  const procesarFila = (xmlFila) => {
    if (!encabezados) {   // primera fila: todas las celdas, para ubicar la columna
      const celdas = new Map();
      for (const m of xmlFila.matchAll(/<c\s+([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const ref = (m[1].match(/\br="([A-Z]+)\d+"/) || [])[1];
        if (ref) celdas.set(colIdx(ref), valorCelda(m[1], m[2], compartidas));
      }
      const max = Math.max(-1, ...celdas.keys());
      encabezados = Array.from({ length: max + 1 }, (_, i) => (celdas.get(i) ?? null));
      col = elegirColumna(encabezados);
      letraCol = letrasDe(col);
      return;
    }
    // Una fila sin ningún valor (relleno al final de la hoja) no cuenta, igual que en el lector PHP.
    if (!xmlFila.includes('<v>') && !xmlFila.includes('<is>')) return;
    filas++;
    // Solo interesa la celda de la columna elegida: se ubica directo, sin recorrer las demás.
    const nFila = (xmlFila.match(/<row\s[^>]*?\br="(\d+)"/) || [])[1];
    const marca = `<c r="${letraCol}${nFila}"`;
    const p = xmlFila.indexOf(marca);
    if (p < 0) { valores.push(null); return; }
    const fin = xmlFila.indexOf('</c>', p), finAuto = xmlFila.indexOf('/>', p), cierraTag = xmlFila.indexOf('>', p);
    // celda autocerrada (<c .../>) = vacía
    if (xmlFila[cierraTag - 1] === '/') { valores.push(null); return; }
    const attrs = xmlFila.slice(p + 3, cierraTag);
    valores.push(valorCelda(attrs, xmlFila.slice(cierraTag + 1, fin < 0 ? undefined : fin), compartidas));
  };

  const trozo = (texto) => {
    resto += texto;
    let i;
    while ((i = resto.indexOf('</row>')) >= 0) {
      const ini = resto.lastIndexOf('<row', i);
      if (ini >= 0) procesarFila(resto.slice(ini, i));
      resto = resto.slice(i + 6);
    }
    if (resto.length > 5_000_000) resto = resto.slice(-1_000_000); // nunca acumular de más
  };

  await new Promise((ok, fallo) => {
    const uz = new Unzip((archivo) => {
      if (archivo.name !== ruta) return;
      archivo.ondata = (err, datos, fin) => {
        if (err) return fallo(err);
        trozo(dec.decode(datos, { stream: !fin }));
        if (fin) ok();
      };
      archivo.start();
    });
    uz.register(UnzipInflate);
    try {
      const u8 = new Uint8Array(buffer);
      for (let o = 0; o < u8.length; o += 1 << 20) uz.push(u8.subarray(o, Math.min(o + (1 << 20), u8.length)), o + (1 << 20) >= u8.length);
    } catch (e) { fallo(e); }
  });
  if (!encabezados) throw new Error(`La hoja «${hoja}» está vacía.`);
  return { encabezados, filas, valores };
}

/**
 * Hojas del libro con lo que necesita la revisión del repositorio (equivale a getSheets() del lector PHP):
 * { hoja, filas (= filas <row> − 1), cols (de <dimension>, o del encabezado), encabezado (primera fila con datos) }.
 * Recorre cada hoja en streaming: no carga el xml completo.
 */
export async function leerHojas(buffer) {
  const peq = unzipSync(new Uint8Array(buffer), {
    filter: (f) => f.name === 'xl/workbook.xml' || f.name === 'xl/_rels/workbook.xml.rels' || f.name === 'xl/sharedStrings.xml',
  });
  if (!peq['xl/workbook.xml']) throw new Error('El archivo no parece un .xlsx válido.');
  const wb = strFromU8(peq['xl/workbook.xml']);
  const rels = strFromU8(peq['xl/_rels/workbook.xml.rels'] || new Uint8Array());
  const destinos = new Map();
  for (const m of rels.matchAll(/<Relationship\s[^>]*>/g)) {
    const id = (m[0].match(/\bId="([^"]*)"/) || [])[1], t = (m[0].match(/\bTarget="([^"]*)"/) || [])[1];
    if (id && t) destinos.set(id, t.startsWith('/') ? t.slice(1) : 'xl/' + t.replace(/^\.?\//, ''));
  }
  const hojas = [];
  for (const m of wb.matchAll(/<sheet\s[^>]*>/g)) {
    const nombre = ent((m[0].match(/\bname="([^"]*)"/) || [])[1] || '');
    const rid = (m[0].match(/\br:id="([^"]*)"/) || [])[1];
    if (destinos.get(rid)) hojas.push({ hoja: nombre, ruta: destinos.get(rid), filas: 0, cols: 0, encabezado: [], _buf: '', _hallado: false, _cola: '' });
  }
  const compartidas = [];
  if (peq['xl/sharedStrings.xml']) {
    const xml = strFromU8(peq['xl/sharedStrings.xml']);
    for (const m of xml.matchAll(/<si>([\s\S]*?)<\/si>|<si\/>/g)) compartidas.push(m[1] ? textoDe(m[1]) : '');
  }
  const porRuta = new Map(hojas.map((h) => [h.ruta, h]));
  const dec = new TextDecoder('utf-8');
  let pendientes = hojas.length;

  const trozo = (h, texto, fin) => {
    const t = h._cola + texto;
    let n = 0; for (const _ of t.matchAll(/<row[ >\/]/g)) n++;
    h.filas += n;
    h._cola = t.slice(-4);
    if (!h.cols) {
      const d = t.match(/<dimension\s+ref="[A-Z]+\d+(?::([A-Z]+)\d+)?"/);
      if (d && d[1]) h.cols = colIdx(d[1]) + 1;
    }
    if (!h._hallado) {
      h._buf += texto;
      let i;
      while (!h._hallado && (i = h._buf.indexOf('</row>')) >= 0) {
        const fila = h._buf.slice(0, i);
        h._buf = h._buf.slice(i + 6);
        const celdas = new Map();
        for (const c of fila.matchAll(/<c\s+([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
          const ref = (c[1].match(/\br="([A-Z]+)\d+"/) || [])[1];
          if (!ref) continue;
          const v = valorCelda(c[1], c[2], compartidas);
          if (v !== null && v !== '') celdas.set(colIdx(ref), v);
        }
        if (celdas.size) {   // primera fila con datos = encabezado
          const max = Math.max(...celdas.keys());
          h.encabezado = Array.from({ length: max + 1 }, (_, k) => String(celdas.get(k) ?? ''));
          h._hallado = true; h._buf = '';
        }
      }
      if (h._buf.length > 2_000_000) h._buf = '';   // hoja sin filas con datos al inicio: no acumular de más
    }
    if (fin && !h.cols) h.cols = h.encabezado.length;
  };

  await new Promise((ok, fallo) => {
    const uz = new Unzip((archivo) => {
      const h = porRuta.get(archivo.name);
      if (!h) return;
      archivo.ondata = (err, datos, fin) => {
        if (err) return fallo(err);
        trozo(h, dec.decode(datos, { stream: !fin }), fin);
        if (fin && --pendientes === 0) ok();
      };
      archivo.start();
    });
    uz.register(UnzipInflate);
    try {
      const u8 = new Uint8Array(buffer);
      for (let o = 0; o < u8.length; o += 1 << 20) uz.push(u8.subarray(o, Math.min(o + (1 << 20), u8.length)), o + (1 << 20) >= u8.length);
      if (pendientes === 0) ok();
    } catch (e) { fallo(e); }
  });
  return hojas.map((h) => ({ hoja: h.hoja, filas: Math.max(0, h.filas - 1), cols: h.cols, encabezado: h.encabezado }));
}

/** Una hoja es de encuesta si su encabezado tiene la estructura del export de Meta Lead Ads (port de esEstructuraEncuesta). */
export function esEstructuraEncuesta(encabezado) {
  const n = new Set();
  for (const c of encabezado) {
    const k = String(c ?? '').trim().toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    if (k) n.add(k);
  }
  if (!n.has('id') || !n.has('created time')) return false;
  return ['ad id', 'adset id', 'campaign id', 'form id'].some((k) => n.has(k));
}
