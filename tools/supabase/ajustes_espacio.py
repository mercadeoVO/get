#!/usr/bin/env python3
"""
Quita en Supabase índices y restricciones que solo usa el importador local (la web solo LEE leads),
para caber en el plan Free (500 MB). Ejecutar al final, después de claves_foraneas.py. Es idempotente.

- import_log_leads: idx_email y uk_meta_lead_id (deduplicación al importar; la web no busca por ellos).
- import_log_leads_respuestas: la PK sobre `id` (la web nunca busca por id; la unicidad real la da
  uq_resp_lead_preg) y la FK fk_rt_respuesta de respuesta_tema, que depende de esa PK.
"""
from conexion import conectar_pg

SQL = [
    'ALTER TABLE c98_get.respuesta_tema DROP CONSTRAINT IF EXISTS fk_rt_respuesta',
    'ALTER TABLE c98_get.import_log_leads_respuestas DROP CONSTRAINT IF EXISTS import_log_leads_respuestas_pkey',
    'DROP INDEX IF EXISTS c98_get."import_log_leads_idx_email"',
    'DROP INDEX IF EXISTS c98_get."import_log_leads_uk_meta_lead_id"',
]

pc = conectar_pg().cursor()
pc.execute("SELECT pg_database_size(current_database())/1e6")
antes = pc.fetchone()[0]
for s in SQL:
    pc.execute(s)
    print("ok", s)
pc.execute("SELECT pg_database_size(current_database())/1e6")
print(f"base: {antes:.1f} MB -> {pc.fetchone()[0]:.1f} MB")
