#!/usr/bin/env python3
"""
Sincroniza Supabase después de cargar registros nuevos en local (lo lanza leads_importer.php al terminar
una importación, si SUPABASE_AUTOSYNC está activo en app/config_local.php).

Pasos, en orden (si uno falla se detiene y deja el motivo en el registro):
  1. copy_datos.py --only c98_get      (nunca --reset: borraría usuarios y accesos_log)
  2. indices_vistas.py
  3. claves_foraneas.py
  4. vaciar c98_get.cache_dims y recalcular con cache_dims.mjs

Solo corre una sincronización a la vez: si llega otra importación mientras hay una en curso, deja una marca
y, al terminar, se repite una vez para incluir lo último. Registro: tools/supabase/sync_post_import.log
"""
import os, subprocess, sys, time
from datetime import datetime

AQUI = os.path.dirname(os.path.abspath(__file__))
RAIZ = os.path.dirname(os.path.dirname(AQUI))
LOCK = os.path.join(AQUI, '.sync.lock')
PEND = os.path.join(AQUI, '.sync.pendiente')
LOG = os.path.join(AQUI, 'sync_post_import.log')


def log(msg):
    with open(LOG, 'a', encoding='utf8') as f:
        f.write(f"{datetime.now():%Y-%m-%d %H:%M:%S}  {msg}\n")


def paso(nombre, cmd):
    t = time.time()
    log(f"▶ {nombre}")
    r = subprocess.run(cmd, cwd=RAIZ, capture_output=True, text=True, encoding='utf8', errors='replace')
    if r.returncode != 0:
        log(f"✖ {nombre} falló (código {r.returncode}): {(r.stderr or r.stdout)[-600:].strip()}")
        return False
    log(f"✔ {nombre} ({time.time() - t:.0f} s)")
    return True


def sincronizar():
    py = sys.executable
    if not paso('copiar datos', [py, 'tools/supabase/copy_datos.py', '--only', 'c98_get']): return False
    if not paso('índices y vistas', [py, 'tools/supabase/indices_vistas.py']): return False
    if not paso('claves foráneas', [py, 'tools/supabase/claves_foraneas.py']): return False
    # Cualquier resultado calculado durante la copia (datos a medias) se descarta antes de recalcular.
    if not paso('vaciar caché', [py, '-c',
        "import sys; sys.path.insert(0,'tools/supabase'); from conexion import conectar_pg; c=conectar_pg(); cur=c.cursor(); "
        "cur.execute('DELETE FROM c98_get.cache_dims') if True else None; c.commit()"]):
        log('(la tabla de caché aún no existe; se crea al recalcular)')
    return paso('recalcular caché', ['node', 'tools/supabase/cache_dims.mjs'])


def main():
    # Candado: si hay otra sincronización viva (marca de menos de 3 h), solo se anota que hay trabajo nuevo.
    if os.path.exists(LOCK) and time.time() - os.path.getmtime(LOCK) < 3 * 3600:
        open(PEND, 'w').close()
        log('Ya hay una sincronización en curso; se repetirá al terminar.')
        return
    open(LOCK, 'w').write(str(os.getpid()))
    try:
        while True:
            if os.path.exists(PEND): os.remove(PEND)
            log('=== Sincronización con Supabase iniciada ===')
            ok = sincronizar()
            log('=== Terminada ' + ('con éxito ===' if ok else 'CON ERRORES ==='))
            if not ok or not os.path.exists(PEND): break
    finally:
        if os.path.exists(LOCK): os.remove(LOCK)


if __name__ == '__main__':
    main()
