type Op={name:string;description:string;method:string;path:string;body?:boolean;danger?:boolean;query?:boolean};
const ops:Op[]=[];
const add=(name:string,description:string,method:string,path:string,body=false,danger=false,query=false)=>ops.push({name,description,method,path,body,danger,query});
const crud=(name:string,plural:string,path:string,detail=true)=> {
 add('listar_'+plural,'Listar '+plural+'; filtros opcionais na consulta.','GET',path,false,false,true);
 add('criar_'+name,'Criar '+name+' com os campos do cadastro PES Metal.','POST',path,true,name==='automacao');
 if(detail)add('consultar_'+name,'Consultar '+name+' pelo ID.','GET',path+'/{id}');
 add('editar_'+name,'Editar '+name+' pelo ID.','PUT',path+'/{id}',true,name==='automacao');
 add('excluir_'+name,'Excluir '+name+' pelo ID. Requer confirmação explícita do usuário.','DELETE',path+'/{id}',false,true);
};
crud('cliente','clientes','/contacts');crud('lead','leads','/leads');crud('orcamento','orcamentos','/quotes');
crud('compromisso','compromissos','/appointments',false);crud('automacao','automacoes','/automations');crud('servico','servicos','/services',false);crud('projeto','projetos','/projects',false);
add('listar_planilhas','Listar planilhas e previews.','GET','/spreadsheets');
add('abrir_planilha','Consultar planilha, abas, células, estilos, listas de seleção e revisão.','GET','/spreadsheets/{id}');
add('criar_planilha','Criar planilha. body: name, sheets (array de {name,rows,formats,widths,dropdowns,frozenRows}). rows é uma matriz de células.','POST','/spreadsheets',true);
add('salvar_planilha','Salvar planilha com revisão atual. body: name,sheets,revision. Preserve células e formatação não alteradas.','PUT','/spreadsheets/{id}',true);
add('ler_celulas','Ler intervalo de células: query sheet,row,col,height,width (índices iniciados em zero). Máximo 300 linhas por consulta.','GET','/spreadsheets/{id}/cells',false,false,true);
add('editar_celulas','Alterar até 500 células sem substituir a planilha. body: revision, sheet (índice zero), cells [{row,col,value}] (índices zero).','PATCH','/spreadsheets/{id}/cells',true);
add('excluir_planilha','Excluir planilha. body: revision atual.','DELETE','/spreadsheets/{id}',true,true);
add('adicionar_aba','Adicionar aba. body: revision, name (único, até 31), index opcional, ou duplicateOf (índice da aba a copiar).','POST','/spreadsheets/{id}/sheets',true);
add('editar_aba','Renomear e/ou mover aba. body: revision, index, name e/ou toIndex.','PATCH','/spreadsheets/{id}/sheets',true);
add('excluir_aba','Excluir aba (precisa restar ao menos uma). body: revision, index.','DELETE','/spreadsheets/{id}/sheets',true,true);
add('formatar_celulas','Formatar intervalo. body: revision, sheet, row, col, height, width e format {bg,color,bold,align,num} (ou null para limpar a formatação).','PATCH','/spreadsheets/{id}/format',true);
add('definir_largura_colunas','Largura das colunas. body: revision, sheet, widths [px 40-1000] ou col+width.','PATCH','/spreadsheets/{id}/widths',true);
add('definir_lista','Lista de seleção numa célula. body: revision, sheet, row, col, options [strings] ou null para remover.','PATCH','/spreadsheets/{id}/dropdowns',true);
add('congelar_linhas','Congelar linhas do topo. body: revision, sheet, rows (0 a 3).','PATCH','/spreadsheets/{id}/frozen',true);
add('adicionar_linhas','Adicionar linhas ao fim da aba. body: revision, sheet, count.','POST','/spreadsheets/{id}/rows',true);
add('adicionar_colunas','Adicionar colunas ao fim da aba. body: revision, sheet, count.','POST','/spreadsheets/{id}/columns',true);
add('duplicar_planilha','Duplicar a planilha inteira. body: name opcional.','POST','/spreadsheets/{id}/duplicate',true);
add('ordenar_intervalo','Ordenar linhas de um intervalo. body: revision, sheet, row, col, height, width, sortCol (absoluto, dentro do intervalo), dir asc|desc.','POST','/spreadsheets/{id}/sort',true);
add('listar_conversas','Listar conversas WhatsApp; filtros, limit e offset na consulta.','GET','/whatsapp/conversations',false,false,true);
add('abrir_conversa','Consultar conversa.','GET','/whatsapp/conversations/{id}');
add('criar_conversa','Iniciar conversa com cliente.','POST','/whatsapp/conversations',true);
add('editar_conversa','Alterar informações, favorito ou automação da conversa.','PATCH','/whatsapp/conversations/{id}',true);
add('ler_mensagens','Listar mensagens com limit e offset.','GET','/whatsapp/conversations/{id}/messages',false,false,true);
add('enviar_mensagem','Enviar texto WhatsApp. body: text, client_id (ID único para deduplicação). Confirme destinatário e texto com usuário.','POST','/whatsapp/conversations/{id}/messages',true,true);
for(const a of ['pause','resume','takeover','close'])add('conversa_'+a,'Executar '+a+' na conversa.','POST','/whatsapp/conversations/{id}/'+a,a==='close',true);
add('sincronizar_conversas','Sincronizar conversas do WhatsApp.','POST','/whatsapp/conversations/sync',true);
add('status_whatsapp','Consultar status do WhatsApp.','GET','/whatsapp/status');
add('listar_conexoes','Listar conexões WhatsApp, sem credenciais.','GET','/instances');
add('status_conexao','Consultar status de uma conexão.','GET','/instances/{id}/status');
add('criar_conexao','Criar conexão WhatsApp; o pareamento físico deve ser feito no painel.','POST','/instances',true,true);
add('editar_conexao','Editar metadados da conexão WhatsApp, sem chaves ou webhooks.','PUT','/instances/{id}',true,true);
add('excluir_conexao','Excluir conexão WhatsApp.','DELETE','/instances/{id}',false,true);
add('listar_kanban','Consultar quadro Kanban completo.','GET','/kanban/board');
crud('etapa','etapas','/kanban/stages',false);
add('mover_lead','Mover lead. body: stage_id.','POST','/leads/{id}/stage',true);
add('anotar_lead','Adicionar anotação. body: content.','POST','/leads/{id}/notes',true);
add('favoritar_cliente','Alterar favorito de cliente.','PATCH','/contacts/{id}/favorite',true);
add('automacao_cliente','Alterar automação do cliente.','PATCH','/contacts/{id}/automation',true);
add('duplicar_orcamento','Duplicar orçamento.','POST','/quotes/{id}/duplicate');
add('enviar_orcamento','Enviar orçamento via WhatsApp. Confirme destinatário com usuário.','POST','/quotes/{id}/send',true,true);
for(const [name,path] of Object.entries({metricas:'metrics',leads_por_periodo:'leads-by-period',leads_por_origem:'leads-by-source',leads_por_servico:'leads-by-service',funil:'funnel',campanhas:'campaigns'}))add('relatorio_'+name,'Consultar relatório '+name+'.','GET','/dashboard/'+path,false,false,true);
add('relatorio_visao_geral','Consultar visão geral comercial e financeira.','GET','/dashboard/overview',false,false,true);
add('relatorio_leads','Consultar relatório detalhado de leads.','GET','/dashboard/lead-report',false,false,true);
add('relatorio_atribuicao_whatsapp','Consultar atribuição de leads a conversas WhatsApp.','GET','/dashboard/whatsapp-attribution',false,false,true);
add('status_meta_ads','Consultar status da integração Meta Ads sem credenciais.','GET','/meta-ads/status');
add('relatorio_meta_ads','Consultar relatório da conta Meta Ads já conectada.','GET','/meta-ads/report',false,false,true);
add('consultar_empresa','Consultar configurações da empresa.','GET','/settings/company');
add('editar_empresa','Editar configurações não secretas da empresa.','PUT','/settings/company',true,true);
add('listar_notificacoes','Listar notificações do usuário.','GET','/notifications',false,false,true);
add('ler_notificacao','Marcar notificação como lida.','POST','/notifications/{id}/read');
add('ler_todas_notificacoes','Marcar todas como lidas.','POST','/notifications/read-all');
add('consultar_perfil','Consultar perfil do usuário autorizado.','GET','/auth/me');
add('criar_usuario','Criar usuário do painel. body: email, name, password, role (admin, gestor ou atendente).','POST','/auth/register',true,true);
add('alterar_senha','Alterar a própria senha. body: current_password, new_password.','PUT','/auth/password',true,true);
add('consultar_integracoes','Consultar configurações de integração (segredos são omitidos).','GET','/settings/integrations');
add('url_webhook_whatsapp','Consultar a URL de webhook usada pelo WhatsApp.','GET','/whatsapp/webhook-url');
add('mover_lead_kanban','Mover lead no Kanban. body: lead_id, stage_id.','POST','/kanban/move',true);
add('selecionar_conta_meta_ads','Selecionar a conta de anúncios do Meta Ads. body: account (ID numérico).','POST','/meta-ads/select',true);
add('notificar_orcamentos_expirando','Disparar notificações de orçamentos próximos da expiração.','POST','/quotes/expiring/notify');
add('criar_automacoes_padrao','Criar as automações padrão do sistema.','POST','/automations/seed-defaults',false,true);

const hints:Record<string,string>={
 criar_cliente:'body: name, phone (obrigatórios), email, company, document, address_line, address_city, address_state, address_zip.',
 editar_cliente:'body: name, phone, email, company, document, endereço; envie só campos alterados.',
 criar_lead:'body: name, phone, email, company, service_id, stage_id, source, assigned_user_id.',
 criar_etapa:'body: name, color, position, is_initial, is_won, is_lost.',
 criar_compromisso:'body: title, date, time, description, lead_id, contact_id, user_id.',
 criar_orcamento:'body: title obrigatório, contact_id, lead_id, items [{description,quantity,unit_price}], amount, status (draft/sent/accepted/expired).',
 editar_orcamento:'body: title, contact_id, items, amount, status; preserve os campos existentes.',
 criar_conversa:'body: phone obrigatório, name, instance_name.',
 editar_conversa:'body: favorite, no_automation ou custom_name.',
 enviar_orcamento:'body: phone e instance_name opcionais; confirme o destinatário.',
 criar_conexao:'body: name, sender_name, instance_name, description.',
 editar_conexao:'body: name, sender_name, description, is_default.',
 automacao_cliente:'body: no_automation boolean.',
 favoritar_cliente:'body: is_favorite boolean.',
 editar_empresa:'body: company_name, company_phone, company_whatsapp, company_email, company_city, company_state, company_address, company_business_hours, company_about.',
};
for(const op of ops)if(hints[op.name])op.description+=' '+hints[op.name];
export const operations=ops;
export const toolDefinitions=ops.map(op=>{
 const properties:any={},required:string[]=[];
 if(op.path.includes('{id}')){properties.id={type:'string',description:'ID exato do registro'};required.push('id');}
 if(op.query)properties.query={type:'object',description:'Filtros de consulta (ex.: search, limit, offset, from, to)',additionalProperties:{type:'string'}};
 if(op.body){properties.body={type:'object',description:'Campos JSON da operação conforme documentação do sistema',additionalProperties:true};required.push('body');}
 if(op.danger){properties.confirmed={type:'boolean',description:'Verdadeiro somente após confirmação explícita pelo usuário'};required.push('confirmed');}
 return {name:op.name,description:op.description,inputSchema:{type:'object',properties,required,additionalProperties:false},annotations:{readOnlyHint:op.method==='GET',destructiveHint:op.danger===true||op.method==='DELETE',openWorldHint:/enviar|conexao|whatsapp|conversa/.test(op.name),idempotentHint:op.method==='GET'}};
});
