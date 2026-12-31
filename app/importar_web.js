// Web (Vercel): la importación manual usa el mismo asistente por pasos que la versión local
// (Hojas → Columnas → Temas → Confirmar). Las encuestas ya cargadas, cuando su configuración es fiable,
// se cargan solas sin pasar por el mapeo. El mapeo de candidatos sigue siendo
// de la versión local.

const nf = x => Number(x||0).toLocaleString('es-CO');
const hojaWeb = nombre => state.web.hojas[nombre];
const fiable = d => d.tiene_carga_previa && !d.con_mapeo && d.coincidencia!=null && d.coincidencia>=95;

// ─── Lectura: hoja del repositorio (la lee el servidor) o archivo subido (lo lee el navegador) ───
async function webPreview(nombre){
  const w=hojaWeb(nombre), datos={hoja:nombre,archivo:w.archivo};
  if(w.fuente.ref) return postJson('importar_preview',{...datos,ref:w.fuente.ref});
  const r=await XLSXWEB.leerFilas(w.fuente.buffer,nombre,0,3000);
  return postGz('importar_muestra',{...datos,encabezados:r.encabezados,filas:r.filas});
}
async function webColumnas(nombre){
  const w=hojaWeb(nombre);
  if(w.fuente.ref) return postJson('importar_columnas',{ref:w.fuente.ref,hoja:nombre});
  const r=await XLSXWEB.leerFilas(w.fuente.buffer,nombre,0,20);
  return postGz('importar_columnas',{encabezados:r.encabezados,filas:r.filas,hoja:nombre});
}
// ¿Cuántos registros de la hoja COMPLETA faltan en la base? (los nuevos suelen estar al final)
async function webContarNuevos(nombre){
  const w=hojaWeb(nombre);
  if(w.fuente.ref) return postJson('hoja_nuevos_drive',{ref:w.fuente.ref,hoja:nombre});
  const {valores}=await XLSXWEB.leerColumna(w.fuente.buffer,nombre,enc=>{
    const i=enc.findIndex(x=>String(x??'').trim().toLowerCase().includes('id'));
    const exacto=enc.findIndex(x=>['id','lead id','lead_id'].includes(String(x??'').trim().toLowerCase()));
    return exacto>=0?exacto:Math.max(i,0);
  });
  return postGz('contar_ids',{ids:valores});
}

async function webImportarHoja(nombre,config,avance){
  const w=hojaWeb(nombre);
  const est={desde:0,importId:null,nullMeta:0,ins:0,dup:0,proc:0};
  let tam=2500;
  for(;;){
    const t=Date.now(); let d;
    const comun={hoja:nombre,archivo:w.archivo,config,desde:est.desde,import_id:est.importId,null_meta:est.nullMeta};
    try{
      if(w.fuente.ref) d=await postJson('importar_lote',{...comun,ref:w.fuente.ref,tam});
      else{
        const r=await XLSXWEB.leerFilas(w.fuente.buffer,nombre,est.desde,tam);
        d=await postGz('importar_filas',{...comun,encabezados:r.encabezados,filas:r.filas,hay_mas:r.hayMas});
      }
    }catch(e){
      if(e.status===413&&tam>200){ tam=Math.max(200,Math.floor(tam/2)); continue; }
      throw new Error(`${e.message}${est.importId?` (quedaron escritas ${nf(est.desde)} filas; al repetir la carga no se duplican)`:''}`);
    }
    est.importId=d.import_id; est.desde=d.siguiente; est.nullMeta=d.null_meta;
    est.ins+=d.lote.insertadas; est.dup+=d.lote.duplicadas; est.proc+=d.lote.procesadas;
    if(avance) avance(est);
    const seg=(Date.now()-t)/1000; tam=Math.round(Math.min(6000,Math.max(500,seg>35?tam*0.6:seg<15?tam*1.4:tam)));
    if(!d.hay_mas) return est;
  }
}

// Respuestas únicas por pregunta para el paso «Temas»
async function webValores(){
  const out={};
  for(const nombre of state.selectedSheets){
    const w=hojaWeb(nombre);
    let parte;
    if(w.fuente.ref) parte=(await postJson('importar_valores',{ref:w.fuente.ref,hoja:nombre,headers:state.temasHeaders})).preguntas;
    else{
      const r=await XLSXWEB.leerFilas(w.fuente.buffer,nombre,0);
      parte={};
      state.temasHeaders.forEach(cab=>{
        const i=r.encabezados.findIndex(x=>String(x)===cab); if(i<0) return;
        const clave=state.temasPreguntas.find(p=>p.header===cab)?.clave??cab, m=new Map(); let vacias=0, truncado=false;
        for(const f of r.filas){ const v=String(f[i]??'').trim().slice(0,200);
          if(!v) vacias++; else if(!m.has(v)&&m.size>=200) truncado=true; else m.set(v,(m.get(v)||0)+1); }
        parte[clave]={valores:[...m].sort((a,b)=>b[1]-a[1]).map(([valor,n])=>({valor,n})),truncado,vacias};
      });
    }
    for(const [preg,info] of Object.entries(parte)){
      if(!out[preg]){ out[preg]=info; continue; }
      const m=new Map(out[preg].valores.map(v=>[v.valor,v.n])); info.valores.forEach(v=>m.set(v.valor,(m.get(v.valor)||0)+v.n));
      out[preg]={valores:[...m].sort((a,b)=>b[1]-a[1]).map(([valor,n])=>({valor,n})),truncado:out[preg].truncado||info.truncado,vacias:out[preg].vacias+info.vacias};
    }
  }
  return out;
}

// ─── Antes del mapeo: cargar solas las hojas ya cargadas ───
// Devuelve las hojas que sí necesitan pasar por el asistente, con los mensajes de lo cargado.
async function webAutoCargar(nombres,estado){
  const manuales=[], hechas=[];
  for(const nombre of nombres){
    estado(`Comprobando si «${nombre}» ya está cargada…`);
    const d=state.web.sugerido[nombre]||await webPreview(nombre);
    state.web.sugerido[nombre]=d;
    if(!(cargaAutomatica()&&fiable(d))){ manuales.push(nombre); continue; }
    const c=await webContarNuevos(nombre);
    if(!c.nuevos){ hechas.push(`«${nombre}»: ya estaba cargada y no tiene registros nuevos.`); continue; }
    const r=await webImportarHoja(nombre,{...d.config,heredaDe:d.previa_id||null},
      e=>estado(`«${nombre}» ya estaba cargada: cargando sus registros nuevos… fila ${nf(e.desde)} · ${nf(e.ins)} nuevos`));
    hechas.push(`«${nombre}»: ${nf(r.ins)} registros nuevos cargados automáticamente.`);
  }
  return {manuales,hechas};
}

const aviso=(donde,tipo,html)=>{ document.getElementById(donde).innerHTML=html?`<div class="alert alert-${tipo}">${html}</div>`:''; };

// Paso 2 → 3 en la web (lo llama loadPreviewAndGoS3). false = no queda nada que mapear.
async function webAntesDeMapear(){
  const btn=document.getElementById('s2-cont');
  btn.disabled=true; aviso('s2-err');
  try{
    const {manuales,hechas}=await webAutoCargar(state.selectedSheets.slice(),t=>{ btn.textContent='Revisando…'; aviso('s2-err','info',h(t)); });
    aviso('s2-err','info',hechas.map(h).join('<br>'));
    if(hechas.length){ loadLogs(); loadStats(); recargarPendientes(); }
    state.sheets.forEach((s,i)=>{ if(!manuales.includes(s.name)) setSheet(i,false); });
    updateSheetSelCount();
    if(!manuales.length) return false;
    // La configuración detectada de una carga anterior queda propuesta en el paso de columnas
    const prev=manuales.map(n=>state.web.sugerido[n]).find(d=>d.tiene_carga_previa);
    const auto=prev&&prev.config.autoGeo;
    if(auto) state.autoGeo={enabled:true,source:auto.source||'adset_name',levels:[...auto.levels]};
    return true;
  }catch(e){ aviso('s2-err','err',h(e.message)); return false; }
  finally{ btn.textContent='Continuar →'; btn.disabled=!state.selectedSheets.length; }
}

// ─── Entradas al asistente ───
function prepararAsistente(archivo,fuente,hojas){
  resetAll();
  state.web={hojas:{},sugerido:{}};
  state.file={name:archivo};
  state.sheets=hojas.map(x=>({name:x.name,rows:x.rows,cols:x.cols,valid:x.valid,reason:x.reason}));
  hojas.forEach(x=>{ state.web.hojas[x.name]={fuente,archivo}; });
  renderSheetSelector();
}

// «Analizar archivo»: paso 2 con las hojas del archivo subido
async function webAnalizarArchivo(){
  const btn=document.getElementById('btn-upload'), pr=document.getElementById('upload-progress');
  aviso('s1-err'); btn.disabled=true; btn.textContent='Leyendo el archivo…'; pr.style.width='30%';
  try{
    const f=state.file;
    if(!/\.(xlsx|xlsm)$/i.test(f.name)) throw new Error('En la web solo se pueden subir archivos .xlsx o .xlsm. Para .xls, .csv u .ods usa la versión local (http://localhost/get/).');
    if(!window.XLSXWEB) window.XLSXWEB=await import('./xlsx_lib.js')   // si aún no llegó, se espera
      .catch(e=>{ throw new Error(`No se pudo cargar el lector de Excel (${e.message}). Recarga la página con Ctrl+F5.`); });
    const buffer=await f.arrayBuffer(); pr.style.width='60%';
    const hojas=await XLSXWEB.leerHojas(buffer); pr.style.width='100%';
    prepararAsistente(f.name,{buffer},hojas.map(x=>{ const ok=XLSXWEB.esEstructuraEncuesta(x.encabezado)&&x.filas>0;
      return {name:x.hoja,rows:x.filas,cols:x.encabezado.length,valid:ok,reason:ok?'':'no tiene la estructura de Meta Ads o está vacía'}; }));
    goStep(2); avanzarWeb(2,document.querySelector('.stepper'));
  }catch(e){ aviso('s1-err','err',h(e.message)); pr.style.width='0%'; }
  finally{ btn.disabled=false; btn.textContent='Analizar archivo →'; }
}

// «Importar…» de una encuesta del repositorio
async function importarManual(btn){
  const {ref,hoja,archivo,filas}=btn.dataset, res=btn.parentElement.querySelector('.vn-res');
  btn.disabled=true; btn.textContent='Analizando…'; res.style.color='var(--muted)'; res.textContent='Leyendo la hoja en Drive…';
  try{
    state.web={hojas:{[hoja]:{fuente:{ref},archivo}},sugerido:{}};
    const d=await webPreview(hoja);
    if(cargaAutomatica()&&fiable(d)){
      const c=await webContarNuevos(hoja);
      if(!c.nuevos){ res.textContent='Ya está cargada y no tiene registros nuevos.'; return; }
      res.textContent=`Ya está cargada: ${nf(c.nuevos)} registros nuevos, cargando…`;
      await cargarNuevosAuto([btn.parentElement.querySelector('[onclick^="verificarNuevosPend"]')],false);
      return;
    }
    prepararAsistente(archivo,{ref},[{name:hoja,rows:Number(filas),cols:'—',valid:true}]);
    state.web.sugerido[hoja]=d;   // ya analizada: no se vuelve a leer
    toggleSheet(0);
    goStep(2);
    await loadPreviewAndGoS3();
    avanzarWeb(3,document.querySelector('.stepper'));
  }catch(e){ res.style.color='var(--red)'; res.textContent=e.message; }
  finally{ btn.disabled=false; btn.textContent='Importar…'; }
}

// Paso «Confirmar»: importa por lotes con el mapeo elegido
// Todas las respuestas distintas de las columnas electorales (mismas claves que usa el guardado)
async function webValoresElectorales(columnas){
  for(const nombre of state.selectedSheets){
    const cols=columnas.filter(c=>c.sheetName===nombre).sort((a,b)=>a.col.index-b.col.index);
    if(!cols.length) continue;
    const w=hojaWeb(nombre);
    if(w.fuente.ref){
      const d=await postJson('importar_valores',{ref:w.fuente.ref,hoja:nombre,headers:cols.map(c=>String(c.col.header))});
      const listas=Object.values(d.preguntas);   // en el orden de las columnas de la hoja
      if(listas.length===cols.length) cols.forEach((c,i)=>{ c.values=listas[i].valores.map(v=>v.valor).sort(); });
    } else {
      const r=await XLSXWEB.leerFilas(w.fuente.buffer,nombre,0);
      cols.forEach(c=>{
        const vistos=new Set();
        for(const f of r.filas){ const v=String(f[c.col.index]??'').trim(); if(v&&v.toLowerCase()!=='null') vistos.add(v); if(vistos.size>=200) break; }
        c.values=[...vistos].sort();
      });
    }
  }
}

// Parte del contexto electoral que corresponde a una hoja
function electoralDeHoja(nombre){
  const c=state.electoralCtx; if(!c) return null;
  const solo=o=>Object.fromEntries(Object.entries(o||{}).filter(([k])=>k.startsWith(nombre+'::')));
  return {...c,value_maps:solo(c.value_maps),col_meta:solo(c.col_meta)};
}

async function webConfirmar(){
  const btn=document.getElementById('btn-confirm'), sp=document.getElementById('appr-spinner');
  btn.style.display='none'; sp.style.display='flex';
  const hechas=[];
  try{
    for(const nombre of state.selectedSheets){
      const sm=state.sheetMappings[nombre];
      const mapeo={};
      sm.columns.filter(c=>!FIXED_TYPES.has(c.type)&&c.type!=='__skip'&&c.header!==null).forEach(col=>{
        const act=sm.colActions[col.index]||'skip';
        mapeo[col.index]=act==='eav'?'__eav':act==='field'?(sm.colFields[col.index]||'__skip'):'__skip';
      });
      const config={mapeo,extracciones:sm.extractions||[],
        autoGeo:state.autoGeo.enabled&&state.autoGeo.levels.length?{levels:state.autoGeo.levels,source:state.autoGeo.source}:null,
        mpioDefault:sheetManualMunicipio(sm)||null,
        heredaDe:state.web.sugerido[nombre]?.previa_id||null,
        electoral:electoralDeHoja(nombre)};
      const r=await webImportarHoja(nombre,config,
        e=>aviso('appr-result','info',`Importando «${h(nombre)}»… fila ${nf(e.desde)} · ${nf(e.ins)} nuevos`));
      hechas.push(`<b>«${h(nombre)}»</b> (import #${r.importId}): ${nf(r.proc)} filas procesadas · ${nf(r.ins)} nuevos · ${nf(r.dup)} duplicados.`);
    }
    aviso('appr-result','info',`<b>Importación terminada.</b><br>${hechas.join('<br>')}<br><br>Lo que no confirmaste en «Temas» queda en <a href="leads_temas_pendientes.html">Temas pendientes</a>.
      <div style="margin-top:10px;"><button class="btn btn-primary btn-sm" onclick="resetAll()">+ Nueva importación</button></div>`);
    loadLogs(); loadStats(); recargarPendientes(); loadTemasPendientesCount();
  }catch(e){
    aviso('appr-result','err',`${hechas.join('<br>')}<br>${h(e.message)}`);
    btn.style.display='';
  }finally{ sp.style.display='none'; }
}
