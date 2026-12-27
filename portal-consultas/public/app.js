'use strict';

const app = document.getElementById('app');
const state = {
  public: null, me: null, page: 'consultas', error: '', notice: '', busy: false,
  search: { tipo: 'numero_cadastro', valor: '', cadastro: '' },
  results: null, limited: false, selected: null, products: [],
  modo: 'usar_cache', finalidade: '', quote: null, quoteKey: null,
  result: null, history: [], historyPage: 1, historyMore: false, ledger: [],
};
let generation = 0;
let pollTimer = null;

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));
const money = (v) => new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format((v ?? 0) / 100);
function date(v) {
  if (!v) return 'Não informada';
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return v.split('-').reverse().join('/');
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return String(v);
  return new Intl.DateTimeFormat('pt-BR', {
    timeZone: 'America/Sao_Paulo', dateStyle: 'short', timeStyle: 'short',
  }).format(d);
}
const builtinNames = {
  receita_cnpj_base: 'CNPJ — base periódica', receita_cnpj: 'CNPJ — situação atual',
  receita_cpf: 'CPF — situação cadastral', sintegra: 'Sintegra', serasa: 'Serasa', protestos: 'Protestos', spc: 'SPC Brasil', boa_vista: 'Boa Vista', quod: 'Quod',
};
const names = new Proxy(builtinNames, {
  get(target, key) {
    if (typeof key !== 'string') return Reflect.get(target, key);
    if (Object.hasOwn(target, key)) return target[key];
    if (key in Object.prototype) return Reflect.get(target, key);
    const historical = state.me?.nomes_produtos;
    return state.me?.produtos?.find((p) => p.id === key)?.nome ||
      (historical && Object.hasOwn(historical, key) ? historical[key] : '') || key;
  },
});
const statuses = {
  concluida: ['Concluída', 'green'], parcial: ['Parcial', 'amber'], falhou: ['Falhou', 'red'],
  em_processamento: ['Em processamento', 'blue'], pendente: ['Aguardando', 'blue'],
  sucesso: ['Concluída', 'green'], nada_consta: ['Nada consta', 'green'],
  em_verificacao: ['Em verificação', 'amber'],
};
const purposes = {
  analise_credito: 'Análise de crédito',
  atualizacao_cadastral: 'Atualização cadastral',
  execucao_contrato: 'Execução de contrato',
};
const badge = (s) => {
  const [label, color] = statuses[s] ?? [s, ''];
  return `<span class="badge ${color}">${esc(label)}</span>`;
};
const brand = () => '<div class="brand"><span class="brand-mark">A</span><div>Acesys<small>PORTAL DE CONSULTAS</small></div></div>';

async function api(path, body, extra = {}) {
  const headers = { ...extra };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    headers['X-Portal-Request'] = '1';
  }
  if (state.me && path !== '/auth/login' && path !== '/auth/logout') {
    headers['X-Portal-Empresa'] = state.me.empresa.id;
  }
  let response;
  try {
    response = await fetch(`/api/v1${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers, credentials: 'same-origin',
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch {
    throw new Error('Não foi possível conectar ao portal. Verifique a conexão e tente novamente.');
  }
  const data = await response.json();
  if (!response.ok) {
    const err = new Error(data.erro?.mensagem ?? 'Não foi possível concluir a solicitação.');
    err.status = response.status;
    err.code = data.erro?.codigo;
    throw err;
  }
  return data;
}

function resetSession() {
  generation++;
  clearTimeout(pollTimer);
  Object.assign(state, {
    me: null, page: 'consultas', results: null, selected: null, products: [],
    quote: null, quoteKey: null, result: null, history: [], ledger: [],
    search: { tipo: 'numero_cadastro', valor: '', cadastro: '' },
    modo: 'usar_cache', finalidade: '', busy: false, notice: '', error: '',
    billing: null, billingMonth: null, users: null, audit: null, mfa: null,
    enrollment: null, recoveryCodes: null, invitation: null, restrictionRecords: [],
    topupKey: null, topupSignature: null, acesys: null, storage: null,
  });
}

async function handleError(err) {
  if (err.status === 401 || err.code === 'SESSAO_ALTERADA') {
    resetSession();
  }
  if (err.code === 'MFA_NECESSARIO') {
    state.me = null;
    try { state.mfa = await api('/auth/mfa'); } catch {}
  }
  state.error = err.message;
}

async function action(work) {
  if (state.busy) return;
  state.busy = true;
  state.error = '';
  state.notice = '';
  render();
  try {
    await work();
  } catch (err) {
    await handleError(err);
  } finally {
    state.busy = false;
    render();
  }
}

function messages() {
  return `${state.error ? `<div class="alert" role="alert">${esc(state.error)}</div>` : ''}
    ${state.notice ? `<div class="alert success" role="status">${esc(state.notice)}</div>` : ''}`;
}

function renderLogin() {
  app.innerHTML = `<main class="login">
    <section class="login-intro">${brand()}
      <div><h1>Consultas cadastrais da sua empresa.</h1>
      <p>Encontre clientes e fornecedores no Acesys e consulte informações cadastrais, fiscais e de crédito.</p></div>
      <div class="small">Acesso exclusivo para usuários autorizados.</div>
    </section>
    <section class="login-main"><div class="login-card">
      <h1>Entrar no portal</h1><p class="muted">Use o acesso fornecido pela sua empresa.</p>
      ${messages()}
      <form id="login-form">
        <div class="field"><label for="email">E-mail</label><input id="email" name="email" type="email" autocomplete="username" required></div>
        <div class="field"><label for="senha">Senha</label><input id="senha" name="senha" type="password" autocomplete="current-password" required></div>
        <button class="btn full" ${state.busy ? 'disabled' : ''}>Entrar</button>
      </form>
      ${state.public?.demo ? `<div class="demo-accounts">
        <h3>Experimentar a demonstração</h3>
        <p class="muted small">Dados fictícios. Escolha uma conta para entrar.</p>
        ${state.public.usuarios.map((u, i) => `<button class="demo-account" data-demo-login="${i}" ${state.busy ? 'disabled' : ''}>
          <strong>${esc(u.empresa)}</strong><span>${esc(profileNames[u.perfil] || u.perfil)}</span>
        </button>`).join('')}
      </div>` : ''}
    </div></section>
  </main>`;
}

function stats() {
  const w = state.me.carteira;
  if (w.restrita) return '';
  const post = w.modalidade === 'pos_pago';
  const monthly = post && state.me.contrato === 2;
  return `<div class="stats">
    <div class="stat"><div class="stat-label">${monthly ? 'Pós-pago em aberto' : post ? 'Crédito disponível' : 'Saldo disponível'}</div>
      <div class="stat-value" data-testid="saldo">${money(monthly ? w.pospago_usado_centavos : w.disponivel_centavos)}</div>
      <div class="stat-note">${w.reservado_centavos ? `${money(w.reservado_centavos)} reservados em consultas` : monthly ? 'Cobrança mensal pela Acesys' : post ? `${money(w.pospago_usado_centavos)} em consumo pós-pago` : 'Busca no Acesys sem cobrança'}</div></div>
    <div class="stat"><div class="stat-label">Consumo neste mês</div><div class="stat-value">${money(w.consumo_mensal_centavos)}</div>
      <div class="stat-note">${w.limite_mensal_centavos == null ? 'Sem limite mensal definido' : `Limite mensal de ${money(w.limite_mensal_centavos)}`}</div></div>
    <div class="stat"><div class="stat-label">Faturamento</div><div class="stat-value">${w.modalidade ? (post ? 'Pós-pago' : 'Pré-pago') : 'Aguardando ERP'}</div>
      <div class="stat-note">${state.me.contrato === 2 ? 'Cobrança realizada pela Acesys' : 'Condições definidas no ERP AHR'}</div></div>
  </div>`;
}

function refs(list) {
  if (!list?.length) return '<p class="muted small">Nenhuma referência cadastrada.</p>';
  return list.map((r) => `<div class="reference">${Object.entries(r).filter(([, v]) => v != null && v !== '')
    .map(([k, v]) => `<span>${esc(k)}: ${esc(v)}</span>`).join('')}</div>`).join('');
}

function recordView(r) {
  return `<section class="card">
    <div class="card-head"><div><h2><span class="step">2</span>${esc(r.nome)}</h2>
      <p class="muted small">${r.nao_cadastrado ? 'Documento não cadastrado no Acesys' : `Cadastro encontrado no Acesys · ${r.cadastro === 'cliente' ? 'Cliente' : 'Fornecedor'}`}</p></div>
      ${r.nao_cadastrado ? '<span class="badge amber">Não cadastrado</span>' : `<span class="badge blue">Nº ${esc(r.numero)}</span>`}</div>
    <dl class="details">
      <div><dt>${r.tipo_documento === 'cpf' ? 'CPF' : 'CNPJ'}</dt><dd>${esc(r.documento)}</dd></div>
      <div><dt>UF / filial</dt><dd>${esc(r.uf || 'Não informada')} / ${esc(r.filial || '—')}</dd></div>
      <div><dt>Inscrição estadual</dt><dd>${esc(r.inscricao_estadual || 'Não informada')}</dd></div>
    </dl>
    ${r.nao_cadastrado ? `<form data-form="complementar" class="form-grid">
      ${selectField('UF para Sintegra', 'uf', [['', 'Não informada'], ...['AC','AL','AP','AM','BA','CE','DF','ES','GO','MA','MT','MS','MG','PA','PB','PR','PE','PI','RJ','RN','RS','RO','RR','SC','SP','SE','TO'].map(u => [u,u])], r.uf || '')}
      ${r.tipo_documento === 'cpf' ? field('Data de nascimento para CPF', 'data_nascimento', state.search.data_nascimento || '', 'date') : ''}
      <div class="field align-end"><button class="btn secondary" ${dis()}>Salvar dados complementares</button></div>
    </form>` : ''}
    <div class="references">
      <div><h3>Referências comerciais</h3>${refs(r.referencias_comerciais)}</div>
      <div><h3>Referências bancárias</h3>${Object.hasOwn(r, 'referencias_bancarias') ? refs(r.referencias_bancarias) : '<p class="muted small">Seu perfil não permite visualizar referências bancárias.</p>'}</div>
    </div>
  </section>`;
}

function searchView() {
  const s = state.search;
  const disabled = state.busy ? 'disabled' : '';
  let html = `<section class="card">
    <div class="card-head"><div><h2><span class="step">1</span>Buscar cadastro no Acesys</h2>
    <p class="muted small">A busca é gratuita e considera somente os cadastros da sua empresa.</p></div></div>
    <form id="search-form" class="search-form">
      <div><label for="tipo">Buscar por</label><select id="tipo" name="tipo">
        <option value="numero_cadastro" ${s.tipo === 'numero_cadastro' ? 'selected' : ''}>Número do cadastro</option>
        <option value="documento" ${s.tipo === 'documento' ? 'selected' : ''}>CNPJ ou CPF</option>
      </select></div>
      <div><label for="valor">${s.tipo === 'documento' ? 'CNPJ ou CPF' : 'Número do cadastro'}</label>
        <input id="valor" name="valor" type="text" value="${esc(s.valor)}" maxlength="64" required autocomplete="off"
        placeholder="${s.tipo === 'documento' ? 'Digite o CNPJ ou CPF' : 'Ex.: 1532'}"></div>
      <div><label for="cadastro">Tipo de cadastro</label><select id="cadastro" name="cadastro">
        <option value="">Clientes e fornecedores</option>
        <option value="cliente" ${s.cadastro === 'cliente' ? 'selected' : ''}>Cliente</option>
        <option value="fornecedor" ${s.cadastro === 'fornecedor' ? 'selected' : ''}>Fornecedor</option>
      </select></div>
      <button class="btn" ${disabled}>Buscar cadastro</button>
    </form>
    ${state.me.exemplos?.length ? `<div class="examples"><span class="muted small">Exemplos:</span>
      ${state.me.exemplos.filter((e, i, a) => a.findIndex((x) => x.numero === e.numero) === i).map((e) =>
        `<button type="button" class="chip" data-example="${esc(e.numero)}" ${disabled}>${esc(e.numero)} · ${esc(e.nome)}${e.falha ? ' (falha simulada)' : ''}</button>`
      ).join('')}</div>` : ''}
  </section>`;

  if (state.results) {
    if (!state.results.length) {
      html += '<section class="card"><div class="empty">Nenhum cadastro encontrado no Acesys da sua empresa.</div></section>';
    } else if (state.results.length > 1 || !state.selected) {
      html += `<section class="card"><div class="card-head"><div><h2>${state.results.length} cadastros encontrados</h2>
        <p class="muted small">Escolha qual cadastro deseja consultar.</p></div></div>
        <div class="choices">${state.results.map((r, i) => `<button class="choice ${state.selected === i ? 'selected' : ''}" data-select="${i}" aria-pressed="${state.selected === i}" ${disabled}>
          <span><strong>${esc(r.nome)}</strong><small>${r.cadastro === 'cliente' ? 'Cliente' : 'Fornecedor'} · Nº ${esc(r.numero)} · ${esc(r.documento)} · Filial ${esc(r.filial || '—')}</small></span>
          <span class="badge ${state.selected === i ? 'blue' : ''}">${state.selected === i ? 'Selecionado' : 'Selecionar'}</span>
        </button>`).join('')}</div>
        ${state.limited ? '<p class="muted small section-space">Exibindo os primeiros 20 resultados. Refine a busca por tipo de cadastro.</p>' : ''}
      </section>`;
    }
  }

  if (state.selected !== null && state.results?.[state.selected]) {
    const r = state.results[state.selected];
    html += recordView(r);
    const products = state.me.produtos.filter((p) => !p.tipo || p.tipo === r.tipo_documento);
    html += `<div class="workgrid"><section class="card">
      <div class="card-head"><div><h2><span class="step">3</span>Escolher consultas</h2>
      <p class="muted small">Você verá o valor antes de confirmar.</p></div></div>
      <form id="quote-form"><div class="products">
      ${products.map((p) => `<label class="product ${p.liberado ? '' : 'disabled'}">
        <input type="checkbox" name="produto" value="${esc(p.id)}" ${state.products.includes(p.id) ? 'checked' : ''} ${!p.liberado || state.busy ? 'disabled' : ''}>
        <span class="product-body"><span class="product-title"><span>${esc(p.nome)}</span><span class="nowrap">${p.preco_centavos == null ? '—' : money(p.preco_centavos)}</span></span>
        <span class="product-desc">${p.liberado ? esc(p.descricao) : esc(p.motivo_indisponivel || 'Não liberado para este acesso')}${p.liberado && p.franquia_restante ? ` · Franquia restante: ${esc(p.franquia_restante)}` : ''}</span></span>
      </label>`).join('')}
      </div>
      <div class="options">
        <div class="field"><label for="finalidade">Finalidade da consulta</label>
          <select id="finalidade" name="finalidade" required ${disabled}><option value="">Selecione a finalidade</option>
          ${Object.entries(purposes).map(([k, v]) => `<option value="${k}" ${state.finalidade === k ? 'selected' : ''}>${v}</option>`).join('')}</select></div>
        <div class="field"><label for="modo">Atualização dos dados</label>
          <select id="modo" name="modo" ${disabled}>
            <option value="usar_cache" ${state.modo === 'usar_cache' ? 'selected' : ''}>Reutilizar resultados recentes</option>
            <option value="atualizar" ${state.modo === 'atualizar' ? 'selected' : ''}>Fazer uma nova consulta</option>
          </select></div>
      </div>
      <button class="btn" ${disabled || !state.products.length ? 'disabled' : ''}>Gerar orçamento</button>
      </form>
    </section>
    <section class="card" id="orcamento">
      <div class="card-head"><div><h2><span class="step">4</span>Orçamento</h2>
      <p class="muted small">Confira os valores antes de consultar.</p></div></div>
      ${state.quote ? `
        ${state.quote.itens.map((i) => `<div class="quote-line"><span>${esc(names[i.produto])}
          <small>${i.origem_prevista === 'cache' ? `Resultado salvo em ${esc(date(i.consultado_em))}` : i.franquia ? 'Incluída na franquia mensal' : state.me.fornecedores === 'real' ? 'Nova consulta' : 'Nova consulta simulada'}</small></span>
          <strong class="nowrap">${money(i.preco_centavos)}</strong></div>`).join('')}
        <div class="total"><span>Total máximo</span><span>${money(state.quote.total_maximo_centavos)}</span></div>
        ${state.products.includes('serasa') && state.products.includes('protestos') ? '<p class="muted small">Se o Serasa entregar os protestos completos, a consulta separada de protestos não será cobrada.</p>' : ''}
        <p class="muted small">Válido até ${esc(date(state.quote.expira_em))}. Consultas que falharem não são cobradas.</p>
        <button class="btn full" id="confirm" ${disabled}>${state.busy ? 'Processando…' : 'Confirmar consulta'}</button>
      ` : '<div class="empty">Selecione as consultas e gere um orçamento para ver o total.</div>'}
    </section></div>`;
  }
  if (state.result) html += `<div class="section-space" id="resultado">${resultView(state.result)}</div>`;
  return html;
}

const fieldNames = {
  situacao: 'Situação', nome: 'Nome', data_situacao: 'Data da situação', uf: 'UF',
  inscricao_estadual: 'Inscrição estadual', score: 'Score', quantidade_pendencias: 'Pendências',
  valor_total_centavos: 'Valor total', possui_protestos: 'Possui protestos', possui_restricao: 'Possui restrição',
  quantidade: 'Quantidade', data_ultimo_protesto: 'Último protesto', cobertura: 'Cobertura',
};

function dataView(result, product = result?.produto) {
  if (!result?.dados) return '';
  const custom = product && !Object.hasOwn(builtinNames, product);
  const rows = Object.entries(result.dados).filter(([k]) => Object.hasOwn(fieldNames, k) ||
    (custom && !['titulos', 'ocorrencias'].includes(k))).map(([k, v]) => {
    let value = v;
    if (k.endsWith('_centavos') && typeof v === 'number') value = money(v);
    else if (typeof v === 'boolean') value = v ? 'Sim' : 'Não';
    else if (k.startsWith('data_') && typeof v === 'string') value = date(v);
    else if (v !== null && typeof v === 'object') value = JSON.stringify(v);
    const label = Object.hasOwn(fieldNames, k) ? fieldNames[k] : k.replaceAll('_', ' ').replace(/^./, (s) => s.toUpperCase());
    return `<div class="data-row"><dt>${esc(label)}</dt><dd>${esc(value)}</dd></div>`;
  }).join('');
  let extra = '';
  if (Array.isArray(result.dados.titulos) && result.dados.titulos.length) {
    extra += `<div class="table-wrap section-space"><table><thead><tr><th>Protesto</th><th>Valor</th><th>Local</th></tr></thead><tbody>
      ${result.dados.titulos.map(t => `<tr><td>${esc(date(t.data))}</td><td>${t.valor_centavos == null ? '—' : money(t.valor_centavos)}</td><td>${esc([t.cartorio,t.cidade,t.uf].filter(Boolean).join(' · '))}</td></tr>`).join('')}
    </tbody></table></div>`;
  }
  if (Array.isArray(result.dados.ocorrencias) && result.dados.ocorrencias.length) {
    extra += `<div class="table-wrap section-space"><table><thead><tr><th>Ocorrência</th><th>Credor</th><th>Valor</th></tr></thead><tbody>
      ${result.dados.ocorrencias.map(t => `<tr><td>${esc(t.tipo || '')}</td><td>${esc(t.credor || '')}</td><td>${t.valor_centavos == null ? '—' : money(t.valor_centavos)}</td></tr>`).join('')}
    </tbody></table></div>`;
  }
  return `<dl>${rows}</dl>${extra}`;
}

function resultView(c) {
  return `<section class="card">
    <div class="card-head"><div><h2>Resultado da consulta</h2>
      <p class="muted small">${esc(c.cadastro.nome)} · ${esc(c.cadastro.documento)} · ${esc(date(c.criado_em))}</p></div>
      ${badge(c.status)}</div>
    <p class="muted small">${Object.values(c.itens).some(i => i.simulado) ? 'Dados simulados para demonstração. ' : ''}${c.dados_excluidos ? (c.contrato === 2 ? '' : 'Os dados desta consulta foram excluídos após o período de retenção. ') : ''}Finalidade: ${esc(purposes[c.finalidade] || c.finalidade)}.</p>
    ${storageStatusView(c)}
    ${c.estornada ? `<p class="alert info">Consulta estornada: ${money(c.estorno?.valor_centavos)}.</p>` : ''}
    <div class="results">${Object.values(c.itens).map((i) => `<article class="result">
      <div class="result-head"><h3>${esc(names[i.produto])}</h3>${badge(i.status)}</div>
      ${['falhou', 'em_verificacao'].includes(i.status) ? `<p class="muted small">${esc(i.erro)}</p>` : ''}
      ${i.status === 'pendente' ? '<p class="muted small">Aguardando resposta do fornecedor…</p>' : ''}
      ${dataView(i, i.produto)}
      ${i.anterior ? `<p class="small section-space"><span class="badge amber">Resultado anterior desatualizado</span></p>${dataView(i.anterior, i.produto)}` : ''}
      ${i.comercial?.fiscal ? `<p class="muted small">CBS ${esc(i.comercial.fiscal.cbs_percentual)}% · IBS ${esc(i.comercial.fiscal.ibs_percentual)}%${i.comercial.fiscal.vigencia_inicio ? ` · Vigência fiscal desde ${esc(date(i.comercial.fiscal.vigencia_inicio))}` : ''}</p>` : ''}
      ${i.fonte ? `<div class="result-meta">Fonte: ${esc(i.fonte)} · ${esc(i.fornecedor)}${i.simulado ? ' (simulado)' : ''}<br>
        ${i.atualidade === 'base_periodica' ? 'Base periódica' : i.simulado ? 'Consulta atual simulada' : 'Consulta atual'}
        ${i.atualizado_na_fonte_em ? ` · Fonte atualizada em ${esc(date(i.atualizado_na_fonte_em))}` : ''}<br>
        Consultado em ${esc(date(i.consultado_em))}<br>
        ${c.status === 'em_processamento' ? '' : `Cobrado: <strong>${money(i.cobrado_centavos)}</strong>`}
        ${i.incluido_no_serasa ? ' · Incluído no Serasa' : i.cache ? ' · Resultado salvo, sem cobrança' : i.franquia_utilizada ? ' · Incluída na franquia' : ''}
      </div>` : ''}
    </article>`).join('')}</div>
    <div class="total"><span>${c.status === 'em_processamento' ? 'Valor reservado' : 'Total cobrado'}</span>
      <span>${money(c.status === 'em_processamento' ? c.cobranca.reservado_centavos : c.cobranca.cobrado_centavos)}</span></div>
    ${c.status !== 'em_processamento' && c.cobranca.liberado_centavos ? `<p class="muted small">${money(c.cobranca.liberado_centavos)} da reserva foram liberados.</p>` : ''}
    ${Object.values(c.itens).some(i => i.resultado_indisponivel) ? '<p class="alert info">Um resultado não está mais disponível no Acesys.</p>' : ''}
    ${refundView(c)}
  </section>`;
}

function historyView() {
  return `<section class="card"><div class="card-head"><div><h2>Consultas da empresa</h2>
    <p class="muted small">Abra uma consulta para ver os resultados sem nova cobrança.</p></div></div>
    ${state.history.length ? `<div class="table-wrap"><table class="mobile-table">
      <thead><tr><th>Data</th><th>Cadastro</th><th>Consultas</th><th>Situação</th><th>Cobrado</th><th></th></tr></thead>
      <tbody>${state.history.map((c) => `<tr>
        <td class="nowrap">${esc(date(c.criado_em))}</td>
        <td><strong>${esc(c.cadastro.nome)}</strong><small>${esc(c.cadastro.documento)}</small></td>
        <td>${c.produtos.map((p) => esc(names[p])).join(', ')}</td>
        <td>${badge(c.status)}</td><td class="nowrap">${money(c.cobranca.cobrado_centavos)}</td>
        <td><button class="link" data-history="${esc(c.id)}">Ver detalhes</button></td>
      </tr>`).join('')}</tbody></table></div>` : '<div class="empty">Nenhuma consulta realizada ainda.</div>'}
    <div class="pagination">
      <button class="btn secondary small-btn" data-history-page="${state.historyPage - 1}" ${state.historyPage <= 1 ? 'disabled' : ''}>Anterior</button>
      <span class="small muted">Página ${state.historyPage}</span>
      <button class="btn secondary small-btn" data-history-page="${state.historyPage + 1}" ${!state.historyMore ? 'disabled' : ''}>Próxima</button>
    </div>
  </section>`;
}

function billingView() {
  if (!state.me.acesso_financeiro) {
    return '<section class="card"><div class="empty">Seu perfil não permite visualizar os dados financeiros da empresa.</div></section>';
  }
  const c = state.me.configuracao;
  const b = c?.faturamento;
  let html = stats();
  html += `<section class="card"><div class="card-head"><div><h2>Condições de faturamento</h2>
    <p class="muted small">${state.me.contrato === 2 ? 'Serviços e preços definidos globalmente no ERP AHR. A Acesys cobra mensalmente o consumo da sua empresa.' : 'Recebidas do cadastro do cliente no ERP AHR. Para alterar, entre em contato com a equipe AHR.'}</p></div>
    ${c ? `<span class="badge ${c.ativo ? 'green' : 'red'}">${c.ativo ? 'Ativo' : 'Suspenso'}</span>` : '<span class="badge amber">Aguardando configuração</span>'}</div>`;
  if (c) {
    const details = [
      ['Modalidade', b.modalidade === 'pos_pago' ? 'Pós-pago mensal' : 'Pré-pago'],
      ['Meio de pagamento', b.meio === 'pix' ? 'Pix' : 'Boleto'],
      ['Limite mensal', c.limite_mensal_centavos == null ? 'Sem limite' : money(c.limite_mensal_centavos)],
      ['Versão recebida', c.versao],
      ['Vigente desde', date(c.vigente_desde)],
    ];
    if (b.modalidade === 'pos_pago' && (state.me.contrato !== 2 || b.limite_credito_centavos != null)) {
      details.push(['Limite de crédito', money(b.limite_credito_centavos)]);
    }
    if (b.dia_fechamento) details.push(['Dia de fechamento', b.dia_fechamento]);
    if (b.dia_vencimento) details.push(['Dia de vencimento', b.dia_vencimento]);
    if (b.contato_cobranca) details.push(['Contato para cobrança', b.contato_cobranca]);
    if (b.emissao) details.push(['Emissão da cobrança', b.emissao === 'automatica' ? 'Automática' : 'Com aprovação do financeiro']);
    if (b.centro_custo) details.push(['Centro de custo', b.centro_custo]);
    details.push(['Mensalidade', money(c.mensalidade_centavos ?? 0)]);
    details.push(['Limite diário', c.limite_diario_centavos == null ? 'Sem limite' : money(c.limite_diario_centavos)]);
    details.push(['Emissão da NFS-e', { manual: 'Manual', pagamento: 'Após o pagamento', consumo: 'Por consumo' }[b.nfse ?? 'manual']]);
    html += `<dl class="details">${details.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join('')}</dl>
      ${state.me.configuracoes_agendadas.map((f) => `<p class="muted small">Versão ${esc(f.versao)} agendada para ${esc(date(f.vigente_desde))}.</p>`).join('')}
      ${c.vigencia_fiscal ? `<p class="muted small">Tributação vigente desde ${esc(date(c.vigencia_fiscal.inicio))}. ${c.vigencia_fiscal.cbs_efetivo ? 'CBS e IBS efetivamente cobrados.' : 'CBS e IBS informativos neste período.'}</p>` : ''}
      <div class="table-wrap"><table><thead><tr><th>Consulta liberada</th><th>Preço</th><th>Limite mensal</th>${c.vigencia_fiscal ? '<th>CBS / IBS</th>' : ''}</tr></thead>
      <tbody>${c.produtos.map((p) => `<tr><td>${esc(names[p.produto])}</td><td>${money(p.preco_centavos)}</td>
      <td>${p.limite_mensal_centavos == null ? '—' : money(p.limite_mensal_centavos)}</td>
      ${c.vigencia_fiscal ? `<td>${p.fiscal ? `${esc(p.fiscal.cbs_percentual)}% / ${esc(p.fiscal.ibs_percentual)}%` : '—'}</td>` : ''}</tr>`).join('')}</tbody></table></div>`;
    const historical = state.me.carteira?.saldo_pre_pago_centavos ?? 0;
    if (state.me.contrato === 2 && historical > 0) {
      html += `<p class="muted small section-space">Saldo pré-pago anterior preservado: ${money(historical)}. Para utilizar ou receber esse valor, entre em contato com a Acesys.</p>`;
    }
  }
  html += '</section>';

  html += storageView();
  html += chargesView();

  if (state.me.contrato === 2 && state.me.demo && !state.me.integracao_erp && state.me.acesso_financeiro && b?.modalidade === 'pre_pago') {
    html += `<section class="card"><div class="card-head"><div><h2>Demonstração de recarga</h2></div></div>
      <button class="btn secondary" data-demo-erp="creditar" ${state.busy ? 'disabled' : ''}>Simular recarga de R$ 50,00</button></section>`;
  }

  if (state.me.contrato !== 2 && state.me.demo && !state.me.integracao_erp && ['completo', 'administrador'].includes(state.me.usuario.perfil)) {
    html += `<section class="card"><div class="card-head"><div><h2>Simular envio do ERP AHR</h2>
      <p class="muted small">Disponível somente na demonstração. Os eventos passam pela mesma verificação de assinatura da integração.</p></div></div>
      ${c ? `<form id="demo-config" class="demo-form">
        <div><label for="demo-produto">Consulta</label><select id="demo-produto" name="produto">
          ${c.produtos.map((p) => `<option value="${esc(p.produto)}">${esc(names[p.produto])} — ${money(p.preco_centavos)}</option>`).join('')}
        </select></div>
        <div><label for="demo-preco">Novo preço (R$)</label><input id="demo-preco" name="preco" type="number" min="0" max="100000" step="0.01" required value="${((c.produtos[0]?.preco_centavos ?? 0) / 100).toFixed(2)}"></div>
        <button class="btn secondary" ${state.busy ? 'disabled' : ''}>Simular alteração de preço</button>
      </form>` : ''}
      <div class="actions section-space">
        <button class="btn secondary" data-demo-erp="creditar" ${state.busy ? 'disabled' : ''}>${b?.modalidade === 'pos_pago' ? 'Simular pagamento do pós-pago' : 'Simular recarga de R$ 50,00'}</button>
        ${c ? `<button class="btn secondary" data-demo-erp="suspender" ${state.busy ? 'disabled' : ''}>${c.ativo ? 'Simular suspensão do portal' : 'Simular reativação do portal'}</button>` : ''}
      </div>
    </section>`;
  }

  const ledgerNames = { recarga: 'Recarga', reserva: 'Reserva', cobranca: 'Cobrança', liberacao: 'Liberação', pagamento: 'Pagamento',
    mensalidade: 'Mensalidade', mensalidade_paga: 'Mensalidade paga', estorno_pagamento: 'Estorno de pagamento',
    estorno_consulta: 'Estorno de consulta', regularizacao: 'Regularização', credito: 'Crédito' };
  html += `<section class="card"><div class="card-head"><div><h2>Extrato</h2><p class="muted small">Últimos 100 movimentos da empresa.</p></div></div>
    ${state.ledger.length ? `<div class="table-wrap"><table class="mobile-table"><thead><tr><th>Data</th><th>Movimento</th><th>Descrição</th><th>Modalidade</th><th>Valor</th></tr></thead>
    <tbody>${state.ledger.map((l) => `<tr><td class="nowrap">${esc(date(l.criado))}</td><td>${esc(ledgerNames[l.tipo] || l.tipo)}</td>
    <td>${esc(l.descricao)}</td><td>${l.modalidade === 'pos_pago' ? 'Pós-pago' : 'Pré-pago'}</td><td class="nowrap">${money(l.valor)}</td></tr>`).join('')}</tbody></table></div>`
    : '<div class="empty">Nenhum movimento registrado.</div>'}</section>`;
  return html;
}

function render() {
  if (state.inviteToken) return renderInvitation();
  if (!state.me && state.mfa) return renderMfaGate();
  if (!state.me) return renderLogin();
  const titles = {
    consultas: ['Nova consulta', 'Localize um cliente ou fornecedor e escolha as informações que deseja consultar.'],
    historico: ['Histórico de consultas', 'Consulte os resultados anteriores da sua empresa.'],
    detalhe: ['Detalhes da consulta', 'Resultado registrado no histórico da sua empresa.'],
    faturamento: ['Saldo e faturamento', 'Acompanhe o consumo e as condições comerciais da sua empresa.'],
    usuarios: ['Usuários', 'Gerencie os acessos e os limites dos usuários da sua empresa.'],
    seguranca: ['Segurança', 'Proteja o acesso à sua conta.'],
    acesys: ['Administração Acesys', 'Acompanhe a configuração global, o faturamento mensal e os pagamentos dos clientes.'],
  };
  const [title, subtitle] = titles[state.page];
  const config = state.me.configuracao;
  let content;
  if (state.page === 'consultas') content = stats() + searchView();
  else if (state.page === 'historico') content = historyView();
  else if (state.page === 'detalhe') content = `<p><button class="link" data-nav="historico">← Voltar ao histórico</button></p>${resultView(state.result)}`;
  else if (state.page === 'usuarios') content = usersView();
  else if (state.page === 'seguranca') content = securityView();
  else if (state.page === 'acesys') content = acesysView();
  else content = billingView();

  app.innerHTML = `<div class="shell">
    <aside class="sidebar">${brand()}<nav class="nav" aria-label="Navegação principal">
      ${[['consultas', 'Nova consulta'], ['historico', 'Histórico'],
        ...(state.me.acesso_financeiro ? [['faturamento', 'Saldo e faturamento']] : []),
        ...(state.me.operador_acesys ? [['acesys', 'Administração Acesys']] : []),
        ...(state.me.usuario.perfil === 'administrador' ? [['usuarios', 'Usuários']] : []),
        ['seguranca', 'Segurança']].map(([id, label]) =>
        `<button data-nav="${id}" class="${state.page === id || (id === 'historico' && state.page === 'detalhe') ? 'active' : ''}">${label}</button>`).join('')}
    </nav><div class="sidebar-bottom"><strong>${esc(state.me.empresa.nome)}</strong>${state.me.empresa.fonte === 'demo' ? 'Acesys com dados fictícios' : state.me.armazenamento?.configurado ? 'Acesys: consultas e armazenamento de resultados' : 'Acesys conectado somente para leitura'}</div></aside>
    <div class="main"><header class="topbar"><div class="company">${esc(state.me.empresa.nome)}</div>
      <div class="user"><span class="muted small user-name">${esc(state.me.usuario.nome)}</span><button class="btn secondary small-btn" id="logout">Sair</button></div></header>
      <main class="content">
        ${state.me.demo ? '<div class="banner"><strong>Demonstração</strong><span>Cadastros, fornecedores e valores são fictícios. Nenhuma cobrança real é realizada.</span></div>'
          : state.me.fornecedores === 'real' ? '' : '<div class="banner"><strong>Piloto</strong><span>Os cadastros vêm do Acesys. As consultas a fornecedores ainda são simuladas.</span></div>'}
        <div class="page-head"><div><h1>${title}</h1><p class="muted">${subtitle}</p></div></div>
        ${messages()}
        ${(state.me.carteira.alertas ?? []).map(a => `<div class="alert info">${esc(a.mensagem)}</div>`).join('')}
        ${!config || !config.ativo ? `<div class="alert info">${!config ? (state.me.contrato === 2 ? 'Aguardando a configuração global dos serviços no ERP AHR.' : 'Aguardando a configuração de faturamento do ERP AHR.') : 'O portal desta empresa está suspenso no ERP AHR. O histórico continua disponível.'}</div>` : ''}
        ${content}
      </main>
    </div></div>`;
}

async function refresh() {
  try {
    state.me = await api('/me');
  } catch (err) {
    if (err.code === 'MFA_NECESSARIO') {
      state.me = null;
      state.mfa = await api('/auth/mfa');
      return;
    }
    throw err;
  }
}

async function login(email, senha) {
  await api('/auth/login', { email, senha });
  resetSession();
  await refresh();
}

async function doSearch() {
  state.results = null;
  state.selected = null;
  state.quote = null;
  state.result = null;
  state.products = [];
  const data = await api('/cadastros/busca', state.search);
  state.results = data.resultados;
  state.limited = data.limite_atingido;
  if (data.resultados.length === 1) selectRecord(0);
}

function selectRecord(i) {
  state.selected = i;
  state.quote = null;
  state.result = null;
  const r = state.results[i];
  const initial = r.tipo_documento === 'cpf' ? 'receita_cpf' : 'receita_cnpj';
  state.products = state.me.produtos.filter((p) => p.id === initial && p.liberado).map((p) => p.id);
}

async function loadHistory(page = 1) {
  const data = await api(`/consultas?pagina=${page}`);
  state.history = data.consultas;
  state.historyPage = data.pagina;
  state.historyMore = data.tem_mais;
}

async function navigate(page) {
  clearTimeout(pollTimer);
  generation++;
  await refresh();
  if (page === 'historico') await loadHistory(1);
  if (page === 'faturamento') {
    state.ledger = (await api('/carteira/lancamentos')).lancamentos;
    await loadBilling();
  }
  if (page === 'acesys') await loadAcesys();
  if (page === 'usuarios') await loadUsers();
  if (page === 'seguranca') state.mfa = await api('/auth/mfa');
  if (page === 'consultas' && state.page !== 'consultas') {
    state.result = null;
    state.quote = null;
  }
  state.page = page;
  window.scrollTo(0, 0);
}

function scrollToId(id) {
  requestAnimationFrame(() => document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
}

function poll(id) {
  clearTimeout(pollTimer);
  const gen = generation;
  const tick = async () => {
    try {
      const c = await api(`/consultas/${encodeURIComponent(id)}`);
      if (gen !== generation) return;
      state.result = c;
      if (c.status === 'em_processamento') {
        if (!state.busy) render();
        pollTimer = setTimeout(tick, 600);
      } else {
        await refresh();
        if (gen === generation) render();
      }
    } catch (err) {
      if (gen !== generation) return;
      await handleError(err);
      render();
    }
  };
  pollTimer = setTimeout(tick, 250);
}

document.addEventListener('submit', (event) => {
  event.preventDefault();
  const form = event.target;
  if (form.id === 'login-form') {
    const data = new FormData(form);
    action(() => login(data.get('email'), data.get('senha')));
  } else if (form.id === 'search-form') {
    state.search = Object.fromEntries(new FormData(form));
    action(async () => { await doSearch(); });
  } else if (form.id === 'quote-form') {
    action(async () => {
      state.quote = null;
      state.quote = await api('/orcamentos', {
        cadastro_id: state.results[state.selected].cadastro_id,
        produtos: state.products, modo: state.modo, finalidade: state.finalidade,
      });
      state.quoteKey = crypto.randomUUID();
      scrollToId('orcamento');
    });
  } else if (form.id === 'demo-config') {
    const data = new FormData(form);
    action(async () => {
      await api('/demo/erp', {
        acao: 'configurar', produto: data.get('produto'),
        preco_centavos: Math.round(Number(data.get('preco')) * 100),
      });
      state.quote = null;
      await refresh();
      state.ledger = (await api('/carteira/lancamentos')).lancamentos;
      state.notice = 'Configuração simulada do ERP AHR recebida.';
    });
  }
});

document.addEventListener('input', (event) => {
  const t = event.target;
  if (t.form?.id === 'search-form') state.search[t.name] = t.value;
});

document.addEventListener('change', (event) => {
  const t = event.target;
  if (t.form?.id === 'search-form') {
    state.search[t.name] = t.value;
    if (t.name === 'tipo') {
      render();
      document.getElementById('tipo')?.focus();
    }
  } else if (t.form?.id === 'quote-form') {
    const form = t.form;
    state.products = [...form.querySelectorAll('input[name="produto"]:checked')].map((i) => i.value);
    state.finalidade = form.elements.finalidade.value;
    state.modo = form.elements.modo.value;
    state.quote = null;
    const id = t.id;
    const value = t.value;
    render();
    if (t.name === 'produto') {
      [...document.querySelectorAll('input[name="produto"]')].find((i) => i.value === value)?.focus();
    } else if (id) document.getElementById(id)?.focus();
  } else if (t.id === 'demo-produto') {
    const p = state.me.configuracao.produtos.find((x) => x.produto === t.value);
    document.getElementById('demo-preco').value = (p.preco_centavos / 100).toFixed(2);
  }
});

document.addEventListener('click', (event) => {
  const t = event.target.closest('button');
  if (!t || t.disabled) return;
  if (t.dataset.demoLogin !== undefined) {
    const u = state.public.usuarios[Number(t.dataset.demoLogin)];
    action(() => login(u.email, state.public.senha));
  } else if (t.id === 'logout') {
    action(async () => {
      await api('/auth/logout', {});
      resetSession();
    });
  } else if (t.dataset.nav) {
    action(() => navigate(t.dataset.nav));
  } else if (t.dataset.example) {
    state.search = { tipo: 'numero_cadastro', valor: t.dataset.example, cadastro: '' };
    action(doSearch);
  } else if (t.dataset.select !== undefined) {
    selectRecord(Number(t.dataset.select));
    render();
  } else if (t.id === 'confirm') {
    action(async () => {
      let c;
      try {
        c = await api('/consultas', { orcamento_id: state.quote.orcamento_id }, { 'Idempotency-Key': state.quoteKey });
      } catch (err) {
        if (err.status === 409 && err.code !== 'SESSAO_ALTERADA') state.quote = null;
        await refresh().catch(() => {});
        throw err;
      }
      state.quote = null;
      state.result = await api(`/consultas/${encodeURIComponent(c.consulta_id)}`);
      await refresh();
      poll(c.consulta_id);
      scrollToId('resultado');
    });
  } else if (t.dataset.history) {
    action(async () => {
      state.result = await api(`/consultas/${encodeURIComponent(t.dataset.history)}`);
      state.page = 'detalhe';
      window.scrollTo(0, 0);
      if (state.result.status === 'em_processamento') poll(state.result.id);
    });
  } else if (t.dataset.historyPage) {
    action(() => loadHistory(Number(t.dataset.historyPage)));
  } else if (t.dataset.demoErp) {
    action(async () => {
      const body = t.dataset.demoErp === 'creditar'
        ? { acao: 'creditar' }
        : { acao: 'configurar', ativo: !state.me.configuracao.ativo };
      await api('/demo/erp', body);
      state.quote = null;
      await refresh();
      state.ledger = (await api('/carteira/lancamentos')).lancamentos;
      state.notice = 'Evento simulado do ERP AHR recebido.';
    });
  }
});

(async () => {
  try {
    if (location.hash.startsWith('#convite=')) state.inviteToken = location.hash.slice(9);
    state.public = await api('/publico');
    try { await refresh(); } catch (err) { if (err.status !== 401) throw err; }
  } catch (err) {
    state.error = err.message;
  }
  render();
})();

window.addEventListener('hashchange', () => {
  if (location.hash.startsWith('#convite=')) location.reload();
});
