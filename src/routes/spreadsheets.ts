import { nanoid } from 'nanoid';
import { z } from 'zod';
import { authenticate } from '../lib/auth.js';
import { q, q1, qe } from '../lib/db.js';
import { json, readBody } from '../lib/http.js';

const cell = z.union([z.string().max(12000),z.number().finite(),z.boolean(),z.null()]);
const format = z.object({bg:z.string().regex(/^#[0-9a-f]{6}$/i).optional(),color:z.string().regex(/^#[0-9a-f]{6}$/i).optional(),bold:z.boolean().optional(),align:z.enum(['left','center','right']).optional(),num:z.enum(['text','currency','date','number','percent']).optional()}).strict();
const sheet = z.object({
  name:z.string().trim().min(1).max(31),
  rows:z.array(z.array(cell).max(100)).max(5000),
  formats:z.record(format).default({}),
  widths:z.array(z.number().int().min(40).max(1000)).max(100).default([]),
  dropdowns:z.record(z.array(z.string().max(120)).min(1).max(50)).default({}),
  frozenRows:z.number().int().min(0).max(3).default(0)
}).strict();
const workbook = z.object({name:z.string().trim().min(1).max(120),sheets:z.array(sheet).min(1).max(30)}).strict().superRefine((data,ctx)=>{
  if(new Set(data.sheets.map(s=>s.name.toLowerCase())).size!==data.sheets.length)ctx.addIssue({code:'custom',message:'Nomes de abas precisam ser únicos'});
});
const decode = (row:any) => ({id:row.id,name:row.name,sheets:JSON.parse(row.data),revision:row.revision,created_at:row.created_at,updated_at:row.updated_at});
export async function migrateSpreadsheets() {
  await qe(`CREATE TABLE IF NOT EXISTS spreadsheets (id TEXT PRIMARY KEY, name TEXT NOT NULL, data TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, created_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`);
}

const MAX_ROWS = 5000, MAX_COLS = 100, MAX_BYTES = 950000;
const sheetName = z.string().trim().min(1).max(31).refine(n=>!/[\[\]:*?/\\]/.test(n),{message:'Nome de aba inválido'});
const revZ = z.number().int().min(1);
const rangeInt = (min:number,max:number) => z.number().int().min(min).max(max);
const conflict = (res:any) => json(res,409,{error:'A planilha foi alterada por outra sessão. Leia a revisão atual e tente novamente.'});
const tooBig = (res:any) => json(res,413,{error:'Limite de armazenamento da planilha atingido'});
function emptySheetData(name:string) {
  return { name, rows: Array.from({length:25},()=>Array(12).fill(null)), formats:{}, widths:[], dropdowns:{}, frozenRows:0 };
}
function uniqueName(sheets:any[], base:string, ignoreIndex=-1) {
  const taken = new Set(sheets.filter((_,i)=>i!==ignoreIndex).map((s:any)=>String(s.name).toLowerCase()));
  let name = base.slice(0,31);
  let n = 2;
  while (taken.has(name.toLowerCase())) { const suffix = ` (${n++})`; name = base.slice(0,31-suffix.length)+suffix; }
  return name;
}
async function saveSheets(id:string, revision:number, sheets:any[]) {
  const payload = JSON.stringify(sheets);
  if (Buffer.byteLength(payload) > MAX_BYTES) return { big: true };
  const now = new Date().toISOString();
  const changed = await qe('UPDATE spreadsheets SET data=?,revision=revision+1,updated_at=? WHERE id=? AND revision=?',[payload,now,id,revision]);
  return changed.rowCount ? { revision: revision+1, updated_at: now } : { conflict: true };
}

export async function spreadsheetsRouter(req:any,res:any,url:URL) {
  const user = await authenticate(req);
  if(!user)return json(res,401,{error:'Não autenticado'});
  const path=url.pathname, method=req.method;
  if (path==='/spreadsheets' && method==='GET') {
    const rows=await q('SELECT * FROM spreadsheets ORDER BY updated_at DESC LIMIT 300');
    return json(res,200,{spreadsheets:rows.map(row=>{
      const w=decode(row);const first=w.sheets[0];
      return {id:w.id,name:w.name,revision:w.revision,updated_at:w.updated_at,sheet_count:w.sheets.length,preview:first?.rows.slice(0,5).map((r:any[])=>r.slice(0,6))||[]};
    })});
  }
  if (path==='/spreadsheets' && method==='POST') {
    const body=workbook.safeParse(await readBody(req));
    if(!body.success)return json(res,400,{error:'Planilha inválida',details:body.error.flatten()});
    const id=nanoid(), now=new Date().toISOString(), {name,sheets}=body.data;
    if(Buffer.byteLength(JSON.stringify(sheets))>MAX_BYTES)return json(res,413,{error:'Planilha grande demais'});
    await qe('INSERT INTO spreadsheets (id,name,data,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?)',[id,name,JSON.stringify(sheets),user.id,now,now]);
    return json(res,201,{spreadsheet:{id,name,sheets,revision:1,created_at:now,updated_at:now}});
  }
  const match=path.match(/^\/spreadsheets\/([\w-]+)(?:\/(sheets|cells|format|widths|dropdowns|frozen|rows|columns|duplicate|sort))?$/);
  if(!match)return json(res,404,{error:'Rota não encontrada'});
  const id=match[1], current=await q1('SELECT * FROM spreadsheets WHERE id=?',[id]);
  if(!current)return json(res,404,{error:'Planilha não encontrada'});
  const sub = match[2];

  if(sub==='cells'){
    const parsed=decode(current);
    if(method==='GET'){
      const si=Number(url.searchParams.get('sheet')||0),r=Number(url.searchParams.get('row')||0),c=Number(url.searchParams.get('col')||0),height=Number(url.searchParams.get('height')||50),width=Number(url.searchParams.get('width')||10);
      if(![si,r,c,height,width].every(Number.isInteger)||si<0||r<0||c<0||height<1||width<1||height>300||width>100||!parsed.sheets[si])return json(res,400,{error:'Intervalo inválido'});
      const s=parsed.sheets[si];
      return json(res,200,{id,revision:current.revision,sheet:s.name,row:r,col:c,rows:s.rows.slice(r,r+height).map((row:any[])=>row.slice(c,c+width))});
    }
    if(method==='PATCH'){
      const update=z.object({revision:z.number().int(),sheet:z.number().int().min(0),cells:z.array(z.object({row:z.number().int().min(0).max(4999),col:z.number().int().min(0).max(99),value:cell})).min(1).max(500)}).safeParse(await readBody(req));
      if(!update.success||!parsed.sheets[update.data.sheet])return json(res,400,{error:'Alteração de células inválida'});
      const s=parsed.sheets[update.data.sheet];
      for(const edit of update.data.cells){while(s.rows.length<=edit.row)s.rows.push([]);while(s.rows[edit.row].length<=edit.col)s.rows[edit.row].push(null);s.rows[edit.row][edit.col]=edit.value;}
      const payload=JSON.stringify(parsed.sheets);
      if(Buffer.byteLength(payload)>MAX_BYTES)return json(res,413,{error:'Limite de armazenamento da planilha atingido'});
      const changed=await qe('UPDATE spreadsheets SET data=?,revision=revision+1,updated_at=? WHERE id=? AND revision=?',[payload,new Date().toISOString(),id,update.data.revision]);
      return changed.rowCount?json(res,200,{ok:true,id,revision:update.data.revision+1,updated:update.data.cells.length}):conflict(res);
    }
    return json(res,405,{error:'Método não permitido'});
  }

  // ===================== Abas (sheets) =====================
  if(sub==='sheets'){
    const parsed=decode(current); const sheets=parsed.sheets;
    if(method==='POST'){
      const body=z.object({revision:revZ,name:sheetName.optional(),duplicateOf:rangeInt(0,29).optional(),index:rangeInt(0,30).optional()}).strict().safeParse(await readBody(req));
      if(!body.success||(body.data.duplicateOf===undefined&&!body.data.name))return json(res,400,{error:'Informe revision e name (ou duplicateOf)'});
      if(body.data.revision!==current.revision)return conflict(res);
      if(sheets.length>=30)return json(res,400,{error:'Limite de 30 abas'});
      let created:any;
      if(body.data.duplicateOf!==undefined){
        const src=sheets[body.data.duplicateOf];
        if(!src)return json(res,400,{error:'Aba de origem inexistente'});
        created=JSON.parse(JSON.stringify(src));
        created.name=uniqueName(sheets, body.data.name||`${src.name.slice(0,23)} (cópia)`);
      } else {
        const nm=body.data.name!;
        if(sheets.some((s:any)=>s.name.toLowerCase()===nm.toLowerCase()))return json(res,409,{error:'Já existe uma aba com esse nome'});
        created=emptySheetData(nm);
      }
      const at=body.data.index===undefined?sheets.length:Math.min(body.data.index,sheets.length);
      sheets.splice(at,0,created);
      const r=await saveSheets(id,body.data.revision,sheets);
      if(r.conflict)return conflict(res); if(r.big)return tooBig(res);
      return json(res,201,{ok:true,revision:r.revision,index:at,sheet:{name:created.name}});
    }
    if(method==='PATCH'){
      const body=z.object({revision:revZ,index:rangeInt(0,29),name:sheetName.optional(),toIndex:rangeInt(0,29).optional()}).strict().safeParse(await readBody(req));
      if(!body.success||!sheets[body.data.index])return json(res,400,{error:'Informe revision, index e name ou toIndex'});
      if(body.data.revision!==current.revision)return conflict(res);
      if(body.data.name===undefined&&body.data.toIndex===undefined)return json(res,400,{error:'Nada para alterar'});
      const sh=sheets[body.data.index];
      if(body.data.name!==undefined){
        if(sheets.some((s:any,i:number)=>i!==body.data.index&&s.name.toLowerCase()===body.data.name!.toLowerCase()))return json(res,409,{error:'Já existe uma aba com esse nome'});
        sh.name=body.data.name;
      }
      let movedTo=body.data.index;
      if(body.data.toIndex!==undefined&&body.data.toIndex!==body.data.index){
        const [item]=sheets.splice(body.data.index,1);
        movedTo=Math.min(body.data.toIndex,sheets.length);
        sheets.splice(movedTo,0,item);
      }
      const r=await saveSheets(id,body.data.revision,sheets);
      if(r.conflict)return conflict(res); if(r.big)return tooBig(res);
      return json(res,200,{ok:true,revision:r.revision,index:movedTo,name:sh.name});
    }
    if(method==='DELETE'){
      const body=z.object({revision:revZ,index:rangeInt(0,29)}).strict().safeParse(await readBody(req));
      if(!body.success||!sheets[body.data.index])return json(res,400,{error:'Informe revision e index'});
      if(body.data.revision!==current.revision)return conflict(res);
      if(sheets.length<=1)return json(res,400,{error:'A planilha precisa ter ao menos uma aba'});
      const [removed]=sheets.splice(body.data.index,1);
      const r=await saveSheets(id,body.data.revision,sheets);
      if(r.conflict)return conflict(res); if(r.big)return tooBig(res);
      return json(res,200,{ok:true,revision:r.revision,removed:removed.name,sheets:sheets.length});
    }
    return json(res,405,{error:'Método não permitido'});
  }

  // ===================== Formatação de intervalo =====================
  if(sub==='format'){
    if(method!=='PATCH')return json(res,405,{error:'Método não permitido'});
    const body=z.object({revision:revZ,sheet:rangeInt(0,29),row:rangeInt(0,4999),col:rangeInt(0,99),height:rangeInt(1,500).optional(),width:rangeInt(1,100).optional(),format:format.nullable()}).strict().safeParse(await readBody(req));
    if(!body.success)return json(res,400,{error:'Formatação inválida',details:body.error.flatten()});
    const parsed=decode(current); const s=parsed.sheets[body.data.sheet];
    if(!s)return json(res,400,{error:'Aba inexistente'});
    if(body.data.revision!==current.revision)return conflict(res);
    const h=body.data.height||1, w=body.data.width||1;
    if(body.data.row+h>MAX_ROWS||body.data.col+w>MAX_COLS)return json(res,400,{error:'Intervalo excede os limites da planilha'});
    while(s.rows.length<body.data.row+h)s.rows.push([]);
    for(let r=body.data.row;r<body.data.row+h;r++){
      while(s.rows[r].length<body.data.col+w)s.rows[r].push(null);
      for(let c=body.data.col;c<body.data.col+w;c++){
        const k=`${r}:${c}`;
        if(body.data.format===null){ delete s.formats[k]; }
        else { s.formats[k]={...(s.formats[k]||{}),...body.data.format}; }
      }
    }
    const r=await saveSheets(id,body.data.revision,parsed.sheets);
    if(r.conflict)return conflict(res); if(r.big)return tooBig(res);
    return json(res,200,{ok:true,revision:r.revision,cells:h*w});
  }

  // ===================== Largura das colunas =====================
  if(sub==='widths'){
    if(method!=='PATCH')return json(res,405,{error:'Método não permitido'});
    const widthZ=z.number().int().min(40).max(1000);
    const body=z.object({revision:revZ,sheet:rangeInt(0,29),col:rangeInt(0,99).optional(),width:widthZ.optional(),widths:z.array(widthZ).max(100).optional()}).strict().safeParse(await readBody(req));
    if(!body.success||(body.data.widths===undefined&&(body.data.col===undefined||body.data.width===undefined)))return json(res,400,{error:'Informe widths ou col+width'});
    const parsed=decode(current); const s=parsed.sheets[body.data.sheet];
    if(!s)return json(res,400,{error:'Aba inexistente'});
    if(body.data.revision!==current.revision)return conflict(res);
    if(body.data.widths!==undefined){ s.widths=body.data.widths; }
    else { while(s.widths.length<=body.data.col!)s.widths.push(120); s.widths[body.data.col!]=body.data.width!; }
    const r=await saveSheets(id,body.data.revision,parsed.sheets);
    if(r.conflict)return conflict(res); if(r.big)return tooBig(res);
    return json(res,200,{ok:true,revision:r.revision,widths:s.widths});
  }

  // ===================== Listas (dropdowns) =====================
  if(sub==='dropdowns'){
    if(method!=='PATCH')return json(res,405,{error:'Método não permitido'});
    const body=z.object({revision:revZ,sheet:rangeInt(0,29),row:rangeInt(0,4999),col:rangeInt(0,99),options:z.array(z.string().max(120)).max(50).nullable()}).strict().safeParse(await readBody(req));
    if(!body.success)return json(res,400,{error:'Lista inválida',details:body.error.flatten()});
    const parsed=decode(current); const s=parsed.sheets[body.data.sheet];
    if(!s)return json(res,400,{error:'Aba inexistente'});
    if(body.data.revision!==current.revision)return conflict(res);
    while(s.rows.length<=body.data.row)s.rows.push([]);
    while(s.rows[body.data.row].length<=body.data.col)s.rows[body.data.row].push(null);
    const k=`${body.data.row}:${body.data.col}`;
    const opts=(body.data.options||[]).map(o=>o.trim()).filter(Boolean);
    if(opts.length)s.dropdowns[k]=opts; else delete s.dropdowns[k];
    const r=await saveSheets(id,body.data.revision,parsed.sheets);
    if(r.conflict)return conflict(res); if(r.big)return tooBig(res);
    return json(res,200,{ok:true,revision:r.revision,options:opts});
  }

  // ===================== Congelar linhas =====================
  if(sub==='frozen'){
    if(method!=='PATCH')return json(res,405,{error:'Método não permitido'});
    const body=z.object({revision:revZ,sheet:rangeInt(0,29),rows:rangeInt(0,3)}).strict().safeParse(await readBody(req));
    if(!body.success)return json(res,400,{error:'Informe revision, sheet e rows (0 a 3)'});
    const parsed=decode(current); const s=parsed.sheets[body.data.sheet];
    if(!s)return json(res,400,{error:'Aba inexistente'});
    if(body.data.revision!==current.revision)return conflict(res);
    s.frozenRows=body.data.rows;
    const r=await saveSheets(id,body.data.revision,parsed.sheets);
    if(r.conflict)return conflict(res); if(r.big)return tooBig(res);
    return json(res,200,{ok:true,revision:r.revision,frozenRows:s.frozenRows});
  }

  // ===================== Adicionar linhas =====================
  if(sub==='rows'){
    if(method!=='POST')return json(res,405,{error:'Método não permitido'});
    const body=z.object({revision:revZ,sheet:rangeInt(0,29),count:rangeInt(1,500).optional()}).strict().safeParse(await readBody(req));
    if(!body.success)return json(res,400,{error:'Informe revision e sheet'});
    const parsed=decode(current); const s=parsed.sheets[body.data.sheet];
    if(!s)return json(res,400,{error:'Aba inexistente'});
    if(body.data.revision!==current.revision)return conflict(res);
    const count=body.data.count||1;
    if(s.rows.length+count>MAX_ROWS)return json(res,400,{error:'Limite de 5.000 linhas'});
    const cols=Math.max(10,...s.rows.map((r:any[])=>r.length));
    for(let i=0;i<count;i++){
      const r=s.rows.length;
      s.rows.push(Array(cols).fill(null));
      if(r>0)for(let c=0;c<MAX_COLS;c++){const prev=s.formats[`${r-1}:${c}`];if(prev)s.formats[`${r}:${c}`]={...prev};}
    }
    const r=await saveSheets(id,body.data.revision,parsed.sheets);
    if(r.conflict)return conflict(res); if(r.big)return tooBig(res);
    return json(res,200,{ok:true,revision:r.revision,rows:s.rows.length});
  }

  // ===================== Adicionar colunas =====================
  if(sub==='columns'){
    if(method!=='POST')return json(res,405,{error:'Método não permitido'});
    const body=z.object({revision:revZ,sheet:rangeInt(0,29),count:rangeInt(1,50).optional()}).strict().safeParse(await readBody(req));
    if(!body.success)return json(res,400,{error:'Informe revision e sheet'});
    const parsed=decode(current); const s=parsed.sheets[body.data.sheet];
    if(!s)return json(res,400,{error:'Aba inexistente'});
    if(body.data.revision!==current.revision)return conflict(res);
    const count=body.data.count||1;
    const cols=Math.max(0,...s.rows.map((r:any[])=>r.length));
    if(cols+count>MAX_COLS)return json(res,400,{error:'Limite de 100 colunas'});
    for(const row of s.rows)while(row.length<cols+count)row.push(null);
    const r=await saveSheets(id,body.data.revision,parsed.sheets);
    if(r.conflict)return conflict(res); if(r.big)return tooBig(res);
    return json(res,200,{ok:true,revision:r.revision,cols:cols+count});
  }

  // ===================== Duplicar planilha =====================
  if(sub==='duplicate'){
    if(method!=='POST')return json(res,405,{error:'Método não permitido'});
    const body=z.object({name:z.string().trim().min(1).max(120).optional()}).safeParse(await readBody(req).catch(()=>({})));
    if(!body.success)return json(res,400,{error:'Nome inválido'});
    const src=decode(current);
    const base=(body.data.name||`${src.name.slice(0,110)} (cópia)`).slice(0,120);
    const newId=nanoid(), now=new Date().toISOString();
    await qe('INSERT INTO spreadsheets (id,name,data,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?)',[newId,base,JSON.stringify(src.sheets),user.id,now,now]);
    return json(res,201,{spreadsheet:{id:newId,name:base,revision:1,created_at:now,updated_at:now,sheets:src.sheets}});
  }

  // ===================== Ordenar intervalo =====================
  if(sub==='sort'){
    if(method!=='POST')return json(res,405,{error:'Método não permitido'});
    const body=z.object({revision:revZ,sheet:rangeInt(0,29),row:rangeInt(0,4999),col:rangeInt(0,99),height:rangeInt(1,500),width:rangeInt(1,100),sortCol:rangeInt(0,99),dir:z.enum(['asc','desc']).default('asc')}).strict().safeParse(await readBody(req));
    if(!body.success)return json(res,400,{error:'Parâmetros de ordenação inválidos',details:body.error.flatten()});
    const {sheet:si,row,col,height,width,sortCol,dir}=body.data;
    if(sortCol<col||sortCol>=col+width)return json(res,400,{error:'sortCol precisa estar dentro do intervalo'});
    if(row+height>MAX_ROWS||col+width>MAX_COLS)return json(res,400,{error:'Intervalo excede os limites da planilha'});
    const parsed=decode(current); const s=parsed.sheets[si];
    if(!s)return json(res,400,{error:'Aba inexistente'});
    if(body.data.revision!==current.revision)return conflict(res);
    while(s.rows.length<row+height)s.rows.push([]);
    const items=[];
    for(let i=0;i<height;i++){
      const r=row+i;
      const vals=[]; const fmts=[]; const dds=[];
      for(let j=0;j<width;j++){
        const c=col+j; const k=`${r}:${c}`;
        vals.push((s.rows[r]&&s.rows[r][c]!==undefined)?s.rows[r][c]:null);
        fmts.push(s.formats[k]?{...s.formats[k]}:null);
        dds.push(s.dropdowns[k]?[...s.dropdowns[k]]:null);
      }
      items.push({vals,fmts,dds,key:vals[sortCol-col]});
    }
    const cmp=(a:any,b:any)=>{
      const an=a.key,bn=b.key;
      const ae=an===null||an===undefined||an==='';
      const be=bn===null||bn===undefined||bn==='';
      if(ae&&be)return 0; if(ae)return 1; if(be)return -1;
      let d=0;
      if(typeof an==='number'&&typeof bn==='number')d=an-bn;
      else d=String(an).localeCompare(String(bn),'pt-BR',{numeric:true,sensitivity:'base'});
      return dir==='asc'?d:-d;
    };
    items.sort((a:any,b:any)=>cmp(a,b));
    for(let i=0;i<height;i++){
      const r=row+i; const it=items[i];
      for(let j=0;j<width;j++){
        const c=col+j; const k=`${r}:${c}`;
        while(s.rows[r].length<=c)s.rows[r].push(null);
        s.rows[r][c]=it.vals[j];
        if(it.fmts[j])s.formats[k]=it.fmts[j]; else delete s.formats[k];
        if(it.dds[j])s.dropdowns[k]=it.dds[j]; else delete s.dropdowns[k];
      }
    }
    const r=await saveSheets(id,body.data.revision,parsed.sheets);
    if(r.conflict)return conflict(res); if(r.big)return tooBig(res);
    return json(res,200,{ok:true,revision:r.revision,rows:height});
  }

  if(method==='GET')return json(res,200,{spreadsheet:decode(current)});
  if(method==='PUT'){
    const raw=await readBody(req);const {revision,...payload}=raw||{};
    const data=workbook.safeParse(payload);
    if(!data.success||!Number.isInteger(revision))return json(res,400,{error:'Conteúdo ou revisão inválida'});
    if(Buffer.byteLength(JSON.stringify(data.data.sheets))>MAX_BYTES)return json(res,413,{error:'Planilha grande demais'});
    const now=new Date().toISOString();
    const changed=await qe('UPDATE spreadsheets SET name=?,data=?,revision=revision+1,updated_at=? WHERE id=? AND revision=?',[data.data.name,JSON.stringify(data.data.sheets),now,id,revision]);
    if(!changed.rowCount)return conflict(res);
    return json(res,200,{spreadsheet:{...decode(current),...data.data,revision:revision+1,updated_at:now}});
  }
  if(method==='DELETE'){
    if(user.role!=='admin'&&user.role!=='gestor')return json(res,403,{error:'Sem permissão para excluir'});
    const {revision}=await readBody(req);
    if(!Number.isInteger(revision))return json(res,400,{error:'Informe a revisão'});
    const changed=await qe('DELETE FROM spreadsheets WHERE id=? AND revision=?',[id,revision]);
    return changed.rowCount?json(res,200,{ok:true}):conflict(res);
  }
  return json(res,405,{error:'Método não permitido'});
}
