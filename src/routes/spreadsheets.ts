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
    if(Buffer.byteLength(JSON.stringify(sheets))>950000)return json(res,413,{error:'Planilha grande demais'});
    await qe('INSERT INTO spreadsheets (id,name,data,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?)',[id,name,JSON.stringify(sheets),user.id,now,now]);
    return json(res,201,{spreadsheet:{id,name,sheets,revision:1,created_at:now,updated_at:now}});
  }
  const match=path.match(/^\/spreadsheets\/([\w-]+)(?:\/(cells))?$/);
  if(!match)return json(res,404,{error:'Rota não encontrada'});
  const id=match[1], current=await q1('SELECT * FROM spreadsheets WHERE id=?',[id]);
  if(!current)return json(res,404,{error:'Planilha não encontrada'});
  if(match[2]==='cells'){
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
      if(Buffer.byteLength(payload)>950000)return json(res,413,{error:'Limite de armazenamento da planilha atingido'});
      const changed=await qe('UPDATE spreadsheets SET data=?,revision=revision+1,updated_at=? WHERE id=? AND revision=?',[payload,new Date().toISOString(),id,update.data.revision]);
      return changed.rowCount?json(res,200,{ok:true,id,revision:update.data.revision+1,updated:update.data.cells.length}):json(res,409,{error:'Planilha alterada por outra sessão. Consulte a revisão atual.'});
    }
    return json(res,405,{error:'Método não permitido'});
  }
  if(method==='GET')return json(res,200,{spreadsheet:decode(current)});
  if(method==='PUT'){
    const raw=await readBody(req);const {revision,...payload}=raw||{};
    const data=workbook.safeParse(payload);
    if(!data.success||!Number.isInteger(revision))return json(res,400,{error:'Conteúdo ou revisão inválida'});
    if(Buffer.byteLength(JSON.stringify(data.data.sheets))>950000)return json(res,413,{error:'Planilha grande demais'});
    const now=new Date().toISOString();
    const changed=await qe('UPDATE spreadsheets SET name=?,data=?,revision=revision+1,updated_at=? WHERE id=? AND revision=?',[data.data.name,JSON.stringify(data.data.sheets),now,id,revision]);
    if(!changed.rowCount)return json(res,409,{error:'A planilha foi alterada por outra sessão. Abra a versão mais recente antes de salvar.'});
    return json(res,200,{spreadsheet:{...decode(current),...data.data,revision:revision+1,updated_at:now}});
  }
  if(method==='DELETE'){
    if(user.role!=='admin'&&user.role!=='gestor')return json(res,403,{error:'Sem permissão para excluir'});
    const {revision}=await readBody(req);
    if(!Number.isInteger(revision))return json(res,400,{error:'Informe a revisão'});
    const changed=await qe('DELETE FROM spreadsheets WHERE id=? AND revision=?',[id,revision]);
    return changed.rowCount?json(res,200,{ok:true}):json(res,409,{error:'A planilha mudou. Atualize e tente novamente.'});
  }
  return json(res,405,{error:'Método não permitido'});
}
