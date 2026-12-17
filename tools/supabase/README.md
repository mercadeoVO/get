# Copia de GET a Supabase

> Desde el 2026-12-07 el proyecto está en un plan **Pro** (8 GB de base). Las notas sobre el límite de 500 MB del plan Free explican por qué se recortaron geometrías e índices; ya no son una restricción. Tamaño ese día: 676 MB (707 mil leads, 3,5 M de respuestas).

Copia **a Supabase** (Postgres) las bases locales `C98_GET` y `c98_geo`. La MariaDB local solo se lee; nunca se modifica.

## Conexión

| | Origen (local) | Destino (Supabase) |
|---|---|---|
| Motor | MariaDB, `127.0.0.1:3307`, usuario `root` | Postgres 17, Session pooler (puerto 5432) |
| Credenciales | las de `app/config.php` | `SUPABASE_DB_URL` |
| Schemas | `c98_get`, `c98_geo` | `c98_get`, `c98_geo` (mismos nombres) |

1. Copia `.env.supabase.example` a `.env.supabase` en la raíz del repo y pon la URI real. **No pongas corchetes** alrededor de la contraseña.
2. `.env.supabase` está en `.gitignore`. No lo subas ni lo pegues en chats. Como alternativa, define la variable de entorno `SUPABASE_DB_URL`.
3. Dependencias: `python -m pip install --user psycopg2-binary pymysql`.

`conexion.py` centraliza las dos conexiones (`conectar_mysql()`, `conectar_pg()`); los demás scripts la importan.

## Scripts (orden de ejecución)

Se ejecutan desde la raíz del repo, p. ej. `python tools/supabase/copy_datos.py`.

1. `copy_datos.py` — crea tablas y copia datos. Opciones: `--schema-only`, `--only c98_geo`, `--tables geo_geometry`, `--reset`.
   **Cuidado:** vuelve a crear (DROP + CREATE) cada tabla que copia, solo en Supabase.
2. `indices_vistas.py` — índices (incluido GiST sobre `geo_geometry.geom`) y las vistas `v_import_resumen` y `v_participacion_historica`. Es idempotente.
3. `claves_foraneas.py` — las 19 claves foráneas, con las mismas reglas ON DELETE/UPDATE que en MariaDB. Es idempotente.
4. `simplificar_geometrias.py` — **obligatorio si se copió `c98_geo`**. Simplifica en Supabase los polígonos `high` de municipio, subregión, departamento y región (tolerancia 0.0002° ≈ 22 m): `geo_geometry` pasa de ~193 MB a ~45 MB. Barrio, comuna y zona quedan intactos. El detalle completo sigue en la MariaDB local. `--medir` solo informa; `--respaldo archivo` guarda las filas antes de vaciar la tabla y `--cargar archivo` las recarga.

Para caber en el plan Free (500 MB), Supabase lleva menos índices que MariaDB (la web solo lee):
- `indices_vistas.py` omite los índices no únicos que son prefijo de otro (p. ej. `idx_resp_lead`) y los que solo usa el importador para deduplicar (`import_log_leads.idx_email`, `uk_meta_lead_id`).
- `copy_datos.py` crea `import_log_leads_respuestas` sin PK sobre `id` (`SIN_PK`); por eso `claves_foraneas.py` omite `fk_rt_respuesta`.
- `ajustes_espacio.py` quita esos mismos objetos en una base copiada con versiones anteriores de los scripts. Es idempotente.

## Qué se omite a propósito

- Tablas `*_bkp*` y `bak_*`.
- Índice FULLTEXT de `dim_geo` (tabla deprecada) y longitudes de prefijo de índices.
- Fechas `0000-00-00` de MariaDB pasan a `NULL`.
- `geo_geometry` no tiene FK (su `id_tipo` es polimórfico, igual que en local).

## Diferencias a recordar

- MariaDB compara texto sin distinguir mayúsculas; Postgres sí. Usa `ILIKE` o `lower()`.
- La copia es una foto: los datos locales siguen cambiando. Para refrescar los datos de leads basta `copy_datos.py --only c98_get` y luego `indices_vistas.py` y `claves_foraneas.py` (no hace falta `--reset`, que además borraría las tablas propias de la web como `usuarios` y `accesos_log`).
- Tamaño al 2026-11-17: ~345 MB de 500 MB del plan Free. Al 2026-11-26, con 358 mil leads y 2 M de respuestas, la copia completa sin simplificar geometrías ocuparía ~615 MB: por eso el paso 4.

## Migraciones SQL

`migraciones/*.sql` — cambios de esquema posteriores a la copia, **idempotentes** (se aplican con el SQL Editor de Supabase o `psql "$SUPABASE_DB_URL" -f archivo.sql`). Son propias de la web: no existen en MariaDB.

- `001_usuarios_accesos.sql` — `c98_get.usuarios` (rol, activo) y `c98_get.accesos_log`. Ver `docs/usuarios-accesos.md`. `copy_datos.py --reset` solo recrea las tablas copiadas de MariaDB; no toca estas.

## Caché de resultados de la web (después de cada copia)

Las consultas pesadas de la web (segmentación, analítica, historial) tardan decenas de segundos en Supabase
porque la tabla de leads no cabe en memoria. La función `/api/leads_importer` guarda sus resultados en
`c98_get.cache_dims` y los reutiliza mientras no cambien las importaciones ni la clasificación. Tras copiar
datos nuevos, precalcúlalos para que la primera visita no espere:

```
node tools/supabase/cache_dims.mjs
```

Tarda unos 4 minutos. Si se omite, la primera persona que abra cada pantalla paga ese tiempo (y puede ver un error por tiempo agotado).

## Actualizar la nube (manual)

La nube NO se actualiza sola. En `http://localhost/get/leads_import.html` hay un botón **«☁ Actualizar la nube»**
(solo local) que lanza en segundo plano `sync_post_import.py`: copia los datos (sin `--reset`), índices y vistas,
claves, y vacía y recalcula la caché de la web. Tarda unos 10–15 minutos; la pantalla muestra el estado.
Requiere `.env.supabase` y, en `app/config_local.php` (no versionado), `SUPABASE_SYNC_PYTHON` con la ruta de python.
Avance y errores: `tools/supabase/sync_post_import.log`. También se puede correr a mano: `python tools/supabase/sync_post_import.py`.
