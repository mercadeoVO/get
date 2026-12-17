// Lectura de Drive desde la web con la cuenta de servicio (solo lectura).
// Variables de entorno (Vercel): GOOGLE_SERVICE_ACCOUNT_JSON (el JSON completo de la cuenta) y DRIVE_ROOT_FOLDER.
import { createSign } from 'node:crypto';

const MIME_SHEET = 'application/vnd.google-apps.spreadsheet';
const MIME_XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
let token = null; // { valor, vence }

const b64 = (o) => Buffer.from(typeof o === 'string' ? o : JSON.stringify(o)).toString('base64url');

export function driveConfigurado() {
  return Boolean(process.env.GOOGLE_SERVICE_ACCOUNT_JSON);
}

async function accessToken() {
  if (token && token.vence > Date.now() + 60_000) return token.valor;
  let sa;
  try { sa = JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT_JSON || ''); }
  catch { throw new Error('GOOGLE_SERVICE_ACCOUNT_JSON no es un JSON válido (revisa la variable en Vercel).'); }
  if (!sa.client_email || !sa.private_key) throw new Error('GOOGLE_SERVICE_ACCOUNT_JSON no trae client_email / private_key.');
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
