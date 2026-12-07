/**
 * Google Forms -> HighLevel (LeadConnector API v2)
 *
 * Integração sem gatilhos premium: envia cada resposta de formulário para o
 * HighLevel usando a API, com proteção contra duplicados e uma verificação
 * periódica para não perder nenhuma resposta.
 *
 * Atende DOIS formulários:
 *   - Formulário em um idioma (perguntas identificadas pelo título)
 *   - Formulário multilíngue (PT / ES / EN, uma seção por idioma)
 *
 * Para cada nova resposta:
 *   1) cria/atualiza o CONTATO (nome, telefone, e-mail + tags)
 *   2) adiciona uma NOTA no contato com todas as respostas
 *   3) cria/atualiza a OPORTUNIDADE no pipeline configurado
 *
 * Configuração: veja o README.md. Nenhuma credencial ou ID fica no código;
 * tudo é lido das Propriedades do script.
 */

/* ---------------- Configuração (Propriedades do script) ---------------- */

const PROPS = PropertiesService.getScriptProperties();

const HL = {
  base: 'https://services.leadconnectorhq.com',
  version: '2021-07-28',
  locationId: PROPS.getProperty('HL_LOCATION_ID') || '',
  stageName: PROPS.getProperty('HL_STAGE_NAME') || 'New Lead (Form)'
};

const FORM_SINGLE_ID = PROPS.getProperty('FORM_SINGLE_ID') || '';
const FORM_MULTI_ID = PROPS.getProperty('FORM_MULTI_ID') || '';
const TIMEZONE = PROPS.getProperty('TIMEZONE') || Session.getScriptTimeZone();

const DESTINOS = {};
DESTINOS[FORM_SINGLE_ID] = {
  pipelineName: PROPS.getProperty('PIPELINE_SINGLE') || 'Pre-Qualification',
  tags: ['form-prequalificacao'],
  source: 'Google Form - Pré-qualificação'
};
DESTINOS[FORM_MULTI_ID] = {
  pipelineName: PROPS.getProperty('PIPELINE_MULTI') || 'Pre-Qualification',
  tags: ['form-multilingue'],
  source: 'Google Form - Pre-qualification (PT/ES/EN)'
};

/* ---------- Formulário de um idioma: identifica as perguntas pelo título ---------- */
/* Ajuste as expressões regulares para os títulos das suas perguntas. */
const CAMPOS = [
  ['full_name',      /nome completo/],
  ['phone',          /telefone/],
  ['email',          /^e-?mail/],
  ['first_home',     /primeira casa/],
  ['country_status', /status atual/],
  ['work_type',      /com o que voc. trabalha/],
  ['annual_income',  /quanto voc. ganha/],
  ['time_at_job',    /h. quanto tempo/],
  ['car_payment',    /pagamento mensal de carro/],
  ['down_payment',   /entrada/],
  ['credit_score',   /credit score|fico/],
  ['agent',          /corretor/],
  ['state',          /qual estado/],
  ['home_price',     /valor aproximado/],
  ['timeline',       /em quanto tempo/],
  ['notes',          /algo mais/]
];

/* ---------- Formulário multilíngue: mesmas perguntas por seção, nesta ordem ---------- */
const KEYS = CAMPOS.map(function (c) { return c[0]; });
const SECOES = ['Español', 'Português', 'English'];
const TAG_IDIOMA = { 'Português': 'form-pt', 'Español': 'form-es', 'English': 'form-en' };

const ROTULOS = {
  language: 'Idioma',
  first_home: 'Primeira casa', country_status: 'Status no país', work_type: 'Trabalho',
  annual_income: 'Renda anual', time_at_job: 'Tempo no trabalho', car_payment: 'Pagamento de carro',
  down_payment: 'Entrada ($)', credit_score: 'Credit score (FICO)', agent: 'Corretor',
  state: 'Estado', home_price: 'Valor do imóvel', timeline: 'Prazo de compra', notes: 'Observações'
};

/* ---------------- Gatilho ---------------- */

function aoEnviarFormulario(e) {
  // e.source/e.response apontam sempre para o formulário vinculado ao projeto;
  // o formulário real é identificado pelo gatilho que disparou.
  const formId = formIdDoEvento_(e);
  if (!DESTINOS[formId]) { console.log('Formulário não configurado: ' + formId); return; }
  if (formId === FORM_SINGLE_ID) {
    processar_(formId, FormApp.openById(FORM_SINGLE_ID), e.response);
  } else {
    // No formulário multilíngue, e.response não é confiável: processa as respostas recentes ainda não enviadas.
    enviarPendentes_(formId, new Date(Date.now() - 15 * 60 * 1000));
  }
}

function formIdDoEvento_(e) {
  const t = ScriptApp.getProjectTriggers().filter(function (x) { return x.getUniqueId() === e.triggerUid; })[0];
  return t ? t.getTriggerSourceId() : e.source.getId();
}

/* ---------------- Rede de segurança (roda sozinha a cada 10 min) ---------------- */

/** Envia ao HighLevel qualquer resposta dos formulários que ainda não tenha chegado lá. */
function varrerPendentes() {
  [FORM_SINGLE_ID, FORM_MULTI_ID].forEach(function (id) {
    try { enviarPendentes_(id, new Date(Date.now() - 24 * 60 * 60 * 1000)); }
    catch (err) { console.error('Varredura ' + id + ': ' + err.message); }
  });
}

function enviarPendentes_(formId, desde) {
  const inicio = Number(PROPS.getProperty('HL_DESDE') || 0);
  if (inicio && desde.getTime() < inicio) desde = new Date(inicio);
  const form = FormApp.openById(formId);
  form.getResponses(desde).forEach(function (r) {
    try { processar_(formId, form, r); }
    catch (err) { console.error('Resposta ' + r.getId() + ': ' + err.message); }
  });
}

/** Envia uma resposta uma única vez (controla as já enviadas para não duplicar). */
function processar_(formId, form, resp) {
  const lock = LockService.getScriptLock();
  lock.waitLock(60000);
  try {
    const enviados = JSON.parse(PROPS.getProperty('HL_ENVIADOS') || '[]');
    if (enviados.indexOf(resp.getId()) >= 0) return;
    const dados = formId === FORM_MULTI_ID ? lerRespostaMulti_(form, resp) : lerResposta_(resp);
    enviarParaHighLevel_(dados, DESTINOS[formId]);
    enviados.push(resp.getId());
    PROPS.setProperty('HL_ENVIADOS', JSON.stringify(enviados.slice(-300)));
  } finally {
    lock.releaseLock();
  }
}

/* ---------------- Leitura das respostas ---------------- */

function vazio_() {
  const d = { language: '' };
  KEYS.forEach(function (k) { d[k] = ''; });
  return d;
}

function valor_(ir) {
  const r = ir.getResponse();
  return Array.isArray(r) ? r.join(', ') : String(r || '').trim();
}

function lerResposta_(response) {
  const d = vazio_();
  response.getItemResponses().forEach(function (ir) {
    const titulo = ir.getItem().getTitle().toLowerCase().trim();
    const valor = valor_(ir);
    for (let i = 0; i < CAMPOS.length; i++) {
      if (CAMPOS[i][1].test(titulo) && !d[CAMPOS[i][0]]) { d[CAMPOS[i][0]] = valor; break; }
    }
  });
  d.submitted_at = response.getTimestamp();
  return d;
}

function lerRespostaMulti_(form, response) {
  const perguntas = form.getItems().filter(function (it) {
    const t = it.getType();
    return t !== FormApp.ItemType.PAGE_BREAK && t !== FormApp.ItemType.SECTION_HEADER &&
           t !== FormApp.ItemType.IMAGE && t !== FormApp.ItemType.VIDEO;
  });
  // perguntas[0] = "Idioma / Language"; depois as perguntas de cada idioma, na ordem de SECOES.
  const mapa = {};
  for (let i = 1; i < perguntas.length; i++) {
    const secao = Math.floor((i - 1) / KEYS.length);
    if (secao < SECOES.length) mapa[perguntas[i].getId()] = KEYS[(i - 1) % KEYS.length];
  }
  const d = vazio_();
  response.getItemResponses().forEach(function (ir) {
    const id = ir.getItem().getId();
    if (id === perguntas[0].getId()) d.language = valor_(ir);
    else if (mapa[id]) d[mapa[id]] = valor_(ir);
  });
  d.submitted_at = response.getTimestamp();
  return d;
}

/* ---------------- HighLevel ---------------- */

function enviarParaHighLevel_(d, destino) {
  if (!HL.locationId) throw new Error('Falta a propriedade HL_LOCATION_ID nas Propriedades do script.');

  const partes = (d.full_name || '').split(/\s+/).filter(String);
  const firstName = partes.shift() || '';
  const lastName = partes.join(' ');
  const tags = destino.tags.slice();
  if (TAG_IDIOMA[d.language]) tags.push(TAG_IDIOMA[d.language]);

  // 1) Contato (cria ou atualiza pelo e-mail/telefone)
  const contatoBody = {
    locationId: HL.locationId,
    firstName: firstName,
    lastName: lastName,
    name: d.full_name,
    source: destino.source,
    tags: tags
  };
  // Só envia e-mail/telefone válidos (inválidos fazem o HighLevel recusar o contato; ficam na nota).
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(d.email || '')) contatoBody.email = d.email.trim();
  if (String(d.phone || '').replace(/\D/g, '').length >= 7) contatoBody.phone = d.phone;

  // Sem e-mail/telefone válido o upsert não é aceito: cria o contato só com o nome.
  const contato = (contatoBody.email || contatoBody.phone)
    ? api_('post', '/contacts/upsert', contatoBody)
    : api_('post', '/contacts/', contatoBody);
  const contactId = contato && contato.contact && contato.contact.id;
  if (!contactId) throw new Error('HighLevel não retornou o contato: ' + JSON.stringify(contato));

  // 2) Nota com todas as respostas
  api_('post', '/contacts/' + contactId + '/notes', { body: resumo_(d) });

  // 3) Oportunidade no pipeline do formulário
  const ids = pipelineIds_(destino.pipelineName);
  api_('post', '/opportunities/upsert', {
    locationId: HL.locationId,
    pipelineId: ids.pipelineId,
    pipelineStageId: ids.stageId,
    contactId: contactId,
    name: d.full_name || d.email || d.phone || 'Lead do formulário',
    status: 'open'
  });

  console.log('OK: contato ' + contactId + ' enviado ao pipeline "' + destino.pipelineName + '".');
}

function resumo_(d) {
  const data = d.submitted_at ? Utilities.formatDate(d.submitted_at, TIMEZONE, 'dd/MM/yyyy HH:mm') : '';
  const linhas = ['Formulário de pré-qualificação (' + data + ')'];
  linhas.push('Nome: ' + (d.full_name || '-'), 'Telefone: ' + (d.phone || '-'), 'E-mail: ' + (d.email || '-'));
  Object.keys(ROTULOS).forEach(function (k) {
    if (k === 'language' && !d.language) return;
    linhas.push(ROTULOS[k] + ': ' + (d[k] || '-'));
  });
  return linhas.join('\n');
}

/** Busca (e guarda em cache) os IDs do pipeline e da etapa pelo nome. */
function pipelineIds_(pipelineName) {
  const chave = 'HL_PIPE_' + Utilities.base64EncodeWebSafe(pipelineName);
  const cache = PROPS.getProperty(chave);
  if (cache) return JSON.parse(cache);

  const res = api_('get', '/opportunities/pipelines?locationId=' + encodeURIComponent(HL.locationId));
  const p = (res.pipelines || []).filter(function (x) { return x.name === pipelineName; })[0];
  if (!p) throw new Error('Pipeline não encontrado: ' + pipelineName);
  const s = (p.stages || []).filter(function (x) { return x.name === HL.stageName; })[0];
  if (!s) throw new Error('Etapa não encontrada: ' + HL.stageName + ' em ' + pipelineName);

  const ids = { pipelineId: p.id, stageId: s.id };
  PROPS.setProperty(chave, JSON.stringify(ids));
  return ids;
}

function api_(method, path, body) {
  const token = PROPS.getProperty('HL_TOKEN');
  if (!token) throw new Error('Falta a propriedade HL_TOKEN nas Propriedades do script.');
  const opts = {
    method: method,
    headers: { Authorization: 'Bearer ' + token, Version: HL.version, Accept: 'application/json' },
    muteHttpExceptions: true
  };
  if (body) { opts.contentType = 'application/json'; opts.payload = JSON.stringify(body); }
  const res = UrlFetchApp.fetch(HL.base + path, opts);
  const code = res.getResponseCode();
  const text = res.getContentText();
  if (code >= 300) throw new Error('HighLevel ' + code + ' em ' + path + ': ' + text);
  return text ? JSON.parse(text) : {};
}

/* ---------------- Configuração e testes ---------------- */

/** Rode UMA vez: cria os gatilhos (um por formulário + verificação a cada 10 min). */
function instalarGatilho() {
  if (!FORM_SINGLE_ID || !FORM_MULTI_ID) throw new Error('Configure FORM_SINGLE_ID e FORM_MULTI_ID nas Propriedades do script.');
  ScriptApp.getProjectTriggers().forEach(function (t) { ScriptApp.deleteTrigger(t); });
  [FORM_SINGLE_ID, FORM_MULTI_ID].forEach(function (id) {
    ScriptApp.newTrigger('aoEnviarFormulario').forForm(FormApp.openById(id)).onFormSubmit().create();
  });
  ScriptApp.newTrigger('varrerPendentes').timeBased().everyMinutes(10).create();
  // Só considera respostas a partir de agora (as anteriores não são reenviadas).
  if (!PROPS.getProperty('HL_DESDE')) PROPS.setProperty('HL_DESDE', String(Date.now()));
  console.log('Gatilhos instalados: ' + ScriptApp.getProjectTriggers().length);
}

function verGatilhos() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    console.log(t.getHandlerFunction() + ' / ' + t.getEventType() + ' / ' + t.getTriggerSourceId());
  });
}

/** Teste do formulário de um idioma (contato fictício; apague depois no HighLevel). */
function testarFormularioSimples() {
  enviarParaHighLevel_(dadosTeste_('Teste Integracao', 'teste.integracao@example.com', ''), DESTINOS[FORM_SINGLE_ID]);
}

/** Teste do formulário multilíngue (contato fictício; apague depois no HighLevel). */
function testarFormularioMultilingue() {
  enviarParaHighLevel_(dadosTeste_('Teste Multilingue', 'teste.multilingue@example.com', 'Español'), DESTINOS[FORM_MULTI_ID]);
}

function dadosTeste_(nome, email, idioma) {
  return {
    full_name: nome, phone: '', email: email, language: idioma,
    first_home: 'Sim', country_status: 'Cidadão', work_type: 'W2', annual_income: '80000',
    time_at_job: '3 anos', car_payment: '400', down_payment: '20000', credit_score: '700',
    agent: 'Não', state: 'Florida', home_price: '350000', timeline: 'Agora', notes: 'Teste',
    submitted_at: new Date()
  };
}

/** Envia as respostas do formulário multilíngue que chegaram nos 10 min antes da instalação. */
function enviarPerdidasNaInstalacao() {
  const inicio = Number(PROPS.getProperty('HL_DESDE'));
  const form = FormApp.openById(FORM_MULTI_ID);
  form.getResponses(new Date(inicio - 10 * 60 * 1000)).forEach(function (r) {
    if (r.getTimestamp().getTime() >= inicio) return;
    console.log('Resposta de ' + r.getTimestamp());
    processar_(FORM_MULTI_ID, form, r);
  });
}
