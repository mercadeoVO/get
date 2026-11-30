#!/usr/bin/env python3
"""
Simplifica en Supabase las geometrías grandes de c98_geo.geo_geometry para caber en el plan Free (500 MB).

- Solo toca Supabase. El original, con todo el detalle, sigue en la MariaDB local.
- Se simplifican los polígonos de resolución 'high' de municipio, subregión, departamento y región
  (eran ~165 de 193 MB). Barrio, comuna y zona se dejan intactos: son pequeños y necesitan detalle.
- Tolerancia por defecto 0.0002 grados (~22 m): en el mapa por municipio no se nota.
- Sin pico de espacio: lee las filas ya simplificadas, vacía la tabla (TRUNCATE libera el disco al
  instante) y las vuelve a insertar. Ejecutarlo de nuevo vuelve a simplificar lo ya simplificado
  (cambio mínimo); tras `copy_datos.py` hay que ejecutarlo otra vez.

Uso:
  python tools/supabase/simplificar_geometrias.py              # tolerancia 0.0002
  python tools/supabase/simplificar_geometrias.py --tol 0.0001
  python tools/supabase/simplificar_geometrias.py --medir      # solo informa, no cambia nada
"""
import argparse
import io

from conexion import conectar_pg

TIPOS = ("municipio", "subregion", "departamento", "region")
COLS = ["id", "tipo", "id_tipo", "resolution", "geom", "topojson",
        "centroid_lat", "centroid_lon", "source", "updated_at"]


def esc(v):
    if v is None:
        return r"\N"
    s = str(v)
    return s.replace("\\", "\\\\").replace("\t", "\\t").replace("\n", "\\n").replace("\r", "\\r")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--tol", type=float, default=0.0002)
    ap.add_argument("--medir", action="store_true")
    ap.add_argument("--respaldo", help="archivo donde guardar las filas (formato COPY) antes de vaciar la tabla")
    ap.add_argument("--cargar", help="recargar la tabla desde un respaldo hecho con --respaldo")
    a = ap.parse_args()

    if a.cargar:
        pg = conectar_pg()
        pc = pg.cursor()
        pc.execute("TRUNCATE c98_geo.geo_geometry")
        with open(a.cargar, encoding="utf-8") as f:
            pc.copy_expert(f"COPY c98_geo.geo_geometry ({', '.join(COLS)}) FROM STDIN", f)
        pc.execute("SELECT count(*) FROM c98_geo.geo_geometry")
        print(f"recargadas {pc.fetchone()[0]} filas")
        return

    pg = conectar_pg(autocommit=False)
    pc = pg.cursor()
    cond = "resolution = 'high' AND tipo = ANY(%s)"
    pc.execute("SELECT pg_total_relation_size('c98_geo.geo_geometry')/1e6, pg_database_size(current_database())/1e6")
    tabla, base = pc.fetchone()
    pc.execute(f"""SELECT count(*), sum(extensions.st_memsize(geom))/1e6,
                          sum(extensions.st_memsize(extensions.st_simplifypreservetopology(geom, %s)))/1e6
                   FROM c98_geo.geo_geometry WHERE {cond}""", (a.tol, list(TIPOS)))
    n, antes, despues = pc.fetchone()
    print(f"tabla {tabla:.1f} MB, base {base:.1f} MB; {n} polígonos: {antes:.1f} MB -> {despues:.1f} MB")
    if a.medir:
        return

    sel = ", ".join(
        f"""CASE WHEN {cond} THEN extensions.st_asewkt(extensions.st_multi(
                    extensions.st_simplifypreservetopology(geom, %s)))
                 ELSE extensions.st_asewkt(geom) END""" if c == "geom" else c
        for c in COLS)
    pc.execute(f"SELECT {sel} FROM c98_geo.geo_geometry ORDER BY id", (list(TIPOS), a.tol))
    filas = pc.fetchall()
    buf = io.StringIO()
    for r in filas:
        buf.write("\t".join(esc(v) for v in r) + "\n")
    if a.respaldo:
        with open(a.respaldo, "w", encoding="utf-8", newline="\n") as f:
            f.write(buf.getvalue())
        print(f"respaldo de las filas a cargar: {a.respaldo}")
    buf.seek(0)

    # TRUNCATE confirmado antes del COPY: así el espacio viejo se libera antes de escribir el nuevo
    # (dentro de una sola transacción convivirían los dos y la base pasaría de 500 MB un momento).
    # Si el COPY fallara, se recarga con --cargar <respaldo> o con copy_datos.py --only c98_geo --tables geo_geometry.
    pc.execute("TRUNCATE c98_geo.geo_geometry")
    pg.commit()
    pc.copy_expert(f"COPY c98_geo.geo_geometry ({', '.join(COLS)}) FROM STDIN", buf)
    pg.commit()
    pg.autocommit = True
    pc.execute("SELECT count(*), count(*) FILTER (WHERE NOT extensions.st_isvalid(geom)) FROM c98_geo.geo_geometry")
    total, invalidas = pc.fetchone()
    if total != len(filas):
        raise SystemExit(f"Filas distintas ({total} vs {len(filas)})")
    pc.execute("VACUUM ANALYZE c98_geo.geo_geometry")
    pc.execute("SELECT pg_total_relation_size('c98_geo.geo_geometry')/1e6, pg_database_size(current_database())/1e6")
    tabla, base = pc.fetchone()
    print(f"listo: {total} filas ({invalidas} no válidas); tabla {tabla:.1f} MB, base {base:.1f} MB")


if __name__ == "__main__":
    main()
