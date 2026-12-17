// Lectura de Drive desde la web con la cuenta de servicio (solo lectura).
// Variables de entorno (Vercel): GOOGLE_SERVICE_ACCOUNT_JSON (el JSON completo de la cuenta) y DRIVE_ROOT_FOLDER.
import { createSign } from 'node:crypto';

const MIME_SHEET = 'application/vnd.google-apps.spreadsheet';
const MIME_XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
let token = null; // { valor, vence }

const b64 = (o) => Buffer.from(typeof o === 'string' ? o : JSON.stringify(o)).toString('base64url');

export function driveConfigurado() {
  return Boolean(process.env.GOOGLE_SERVICE_ACCOUNT_JSON || process.env.GOOGLE_SERVICE_ACCOUNT_B64);
}

/**
 * Credenciales de la cuenta de servicio. Acepta, en este orden:
 *  - GOOGLE_SERVICE_ACCOUNT_B64: el JSON codificado en base64 (una sola línea, no se corrompe al pegar);
 *  - GOOGLE_SERVICE_ACCOUNT_JSON: el JSON tal cual, tolerando espacios, BOM y comillas de más.
 * Si ninguna sirve, el error dice qué se recibió (longitud y forma, nunca el contenido).
 */
function credenciales() {
  const intentos = [];
  const b64 = (process.env.GOOGLE_SERVICE_ACCOUNT_B64 || '').trim();
  if (b64) { try { intentos.push(Buffer.from(b64, 'base64').toString('utf8')); } catch { /* se intenta el otro */ } }
  let raw = (process.env.GOOGLE_SERVICE_ACCOUNT_JSON || '').replace(/^\uFEFF/, '').trim();
  if (raw) {
    intentos.push(raw);
    // Pegado como cadena entre comillas (JSON dentro de JSON): se desescapa y se vuelve a intentar.
    if (raw.startsWith('"') && raw.endsWith('"')) { try { const t = JSON.parse(raw); if (typeof t === 'string') intentos.push(t); } catch { /* sigue */ } }
    if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) intentos.push(raw.slice(1, -1));
  }
  for (const t of intentos) {
    try { const sa = JSON.parse(t); if (sa && sa.client_email && sa.private_key) return sa; } catch { /* siguiente */ }
  }
  const v = process.env.GOOGLE_SERVICE_ACCOUNT_JSON || '';
  const forma = v ? `la variable tiene ${v.length} caracteres, empieza con «${v.slice(0, 1)}» y termina con «${v.slice(-1)}» (un JSON válido empieza con «{», termina con «}» y mide unos 2.300)` : 'no hay variable';
  throw new Error(`No se pudo leer la cuenta de servicio de Drive: ${forma}. Usa GOOGLE_SERVICE_ACCOUNT_B64 (el JSON en base64) o vuelve a pegar el JSON completo.`);
}

async function accessToken() {
  if (token && token.vence > Date.now() + 60_000) return token.valor;
  const sa = credenciales();
  const ahora = Math.floor(Date.now() / 1000);
  const cuerpo = b64({ alg: 'RS256', typ: 'JWT' }) + '.' + b64({
    iss: sa.client_email, scope: 'https://www.googleapis.com/auth/drive.readonly',
    aud: 'https://oauth2.googleapis.com/token', iat: ahora, exp: ahora + 3600,
  });
  const firma = createSign('RSA-SHA256').update(cuerpo).sign(sa.private_key, 'base64url');
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${cuerpo}.${firma}` }),
  });
  const j = await r.json();
  if (!j.access_token) throw new Error('Google no dio acceso: ' + (j.error_description || j.error || r.status));
  token = { valor: j.access_token, vence: Date.now() + (j.expires_in || 3600) * 1000 };
  return token.valor;
}

async function gget(url) {
  const r = await fetch(url, { headers: { Authorization: 'Bearer ' + (await accessToken()) } });
  if (!r.ok) {
    const t = (await r.text()).slice(0, 200);
    throw new Error(`Drive respondió ${r.status}: ${t}`);
  }
  return r;
}

/** Descarga un archivo de Drive por su id y lo devuelve como Buffer (Google Sheets se exporta a xlsx). */
export async function descargar(fileId) {
  const id = encodeURIComponent(fileId);
  const meta = await (await gget(`https://www.googleapis.com/drive/v3/files/${id}?fields=id,name,mimeType,size&supportsAllDrives=true`)).json();
  const url = meta.mimeType === MIME_SHEET
    ? `https://www.googleapis.com/drive/v3/files/${id}/export?mimeType=${encodeURIComponent(MIME_XLSX)}`
    : `https://www.googleapis.com/drive/v3/files/${id}?alt=media&supportsAllDrives=true`;
  const r = await gget(url);
  return { nombre: meta.name, buffer: Buffer.from(await r.arrayBuffer()) };
}

/**
 * Lista recursivamente los archivos bajo la carpeta raíz (equivale a driveListarArbol del PHP).
 * Solo devuelve los de las extensiones pedidas ('gsheet' = Google Sheet). `modificado` en segundos (epoch).
 */
export async function listarArbol(extensiones = ['xlsx', 'xlsm', 'gsheet']) {
  const raiz = process.env.DRIVE_ROOT_FOLDER;
  if (!raiz) throw new Error('Falta DRIVE_ROOT_FOLDER en las variables de entorno de Vercel.');
  const salida = []; const cola = [[raiz, '']];
  while (cola.length) {
    const [carpeta, ruta] = cola.shift();
    let pagina = null;
    do {
      const p = new URLSearchParams({
        q: `'${carpeta}' in parents and trashed = false`, pageSize: '1000',
        fields: 'nextPageToken, files(id,name,mimeType,size,modifiedTime)',
        supportsAllDrives: 'true', includeItemsFromAllDrives: 'true',
      });
      if (pagina) p.set('pageToken', pagina);
      const r = await (await gget('https://www.googleapis.com/drive/v3/files?' + p)).json();
      for (const f of r.files || []) {
        if (f.mimeType === 'application/vnd.google-apps.folder') { cola.push([f.id, ruta ? `${ruta}/${f.name}` : f.name]); continue; }
        let ext = (f.name.includes('.') ? f.name.split('.').pop() : '').toLowerCase();
        if (f.mimeType === MIME_SHEET) ext = 'gsheet';
        if (!extensiones.includes(ext)) continue;
        salida.push({
          ref: f.id, ruta: (ruta ? ruta + '/' : '') + f.name, archivo: ext === 'gsheet' ? f.name + '.xlsx' : f.name,
          modificado: Math.floor(Date.parse(f.modifiedTime || 0) / 1000) || 0, tamano: Number(f.size || 0), esSheet: ext === 'gsheet',
        });
      }
      pagina = r.nextPageToken || null;
    } while (pagina);
  }
  return salida.sort((a, b) => (a.ruta < b.ruta ? -1 : a.ruta > b.ruta ? 1 : 0));
}
