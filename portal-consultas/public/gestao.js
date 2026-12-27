'use strict';

const profileNames = { administrador: 'Administrador', completo: 'Acesso completo', cadastral: 'Somente cadastro' };
const chargeStatuses = {
  solicitada: ['Aguardando emissão', 'amber'], emitida: ['Aguardando pagamento', 'blue'],
  paga: ['Paga', 'green'], cancelada: ['Cancelada', ''], estornada: ['Estornada', 'red'],
  sem_cobranca: ['Sem cobrança', 'green'],
};
const dis = () => state.busy ? 'disabled' : '';

function field(label, name, value = '', type = 'text', extra = '') {
  const id = `f-${name}-${++fieldCounter}`;
  return `<div class="field"><label for="${id}">${esc(label)}</label><input id="${id}" name="${esc(name)}" type="${type}" value="${esc(value)}" ${extra}></div>`;
}
let fieldCounter = 0;

function selectField(label, name, options, value = '', extra = '') {
  const id = `f-${name}-${++fieldCounter}`;
  return `<div class="field"><label for="${id}">${esc(label)}</label><select id="${id}" name="${esc(name)}" ${extra}>
    ${options.map(([v, l]) => `<option value="${esc(v)}" ${String(v) === String(value ?? '') ? 'selected' : ''}>${esc(l)}</option>`).join('')}
  </select></div>`;
}

function screen(content) {
  app.innerHTML = `<main class="login">
    <section class="login-intro">${brand()}<div><h1>Consultas cadastrais da sua empresa.</h1>
    <p>Encontre clientes e fornecedores no Acesys e consulte informações cadastrais, fiscais e de crédito.</p></div>
    <div class="small">Acesso exclusivo para usuários autorizados.</div></section>
    <section class="login-main"><div class="login-card">${content}</div></section></main>`;
}

function renderInvitation() {
  screen(`<h1>Aceitar convite</h1><p class="muted">Crie uma senha para acessar o portal.</p>${messages()}
    <form data-form="aceitar-convite">
      ${field('Senha', 'senha', '', 'password', 'minlength="8" maxlength="256" autocomplete="new-password" required')}
      ${field('Confirmar senha', 'confirmacao', '', 'password', 'minlength="8" maxlength="256" autocomplete="new-password" required')}
      <button class="btn full" ${dis()}>Criar acesso</button>
    </form>
    <p class="section-space"><button class="link" data-g="cancelar-convite">Voltar para o login</button></p>`);
}

function mfaForms(m, mandatoryScreen = false) {
  if (state.recoveryCodes) {
    return `<div class="alert info">Guarde estes códigos de recuperação em local seguro. Cada código pode ser usado uma única vez. Eles não serão exibidos novamente.</div>
      <pre class="payment-code">${state.recoveryCodes.map(esc).join('\n')}</pre>
      <button class="btn" data-g="guardar-codigos">Já guardei os códigos</button>`;
  }
  if (m.ativo && m.pendente) {
    return `<form data-form="mfa-verificar">
      ${field('Código do autenticador ou código de recuperação', 'codigo', '', 'text', 'autocomplete="one-time-code" required')}
      <button class="btn full" ${dis()}>Verificar</button></form>`;
  }
  if (!m.ativo) {
    if (!m.disponivel) return '<p class="muted">A autenticação em duas etapas requer a configuração da chave de criptografia pelo responsável pelo portal.</p>';
    if (state.enrollment) {
      return `<p>No seu aplicativo autenticador, adicione uma conta usando a chave abaixo.</p>
        <pre class="payment-code">${esc(state.enrollment.segredo)}</pre>
        <p><a href="${esc(state.enrollment.uri)}">Abrir no aplicativo autenticador</a></p>
        <form data-form="mfa-confirmar">
          ${field('Código de 6 dígitos', 'codigo', '', 'text', 'inputmode="numeric" pattern="[0-9]{6}" autocomplete="one-time-code" required')}
          <button class="btn" ${dis()}>Ativar autenticação</button>
        </form>`;
    }
    return `<form data-form="mfa-iniciar">
      ${field('Senha atual', 'senha', '', 'password', 'autocomplete="current-password" required')}
      <button class="btn" ${dis()}>Configurar autenticação em duas etapas</button></form>`;
  }
  if (mandatoryScreen) return '';
  return `<p><span class="badge green">Ativa</span> ${esc(m.codigos_restantes)} códigos de recuperação restantes.</p>
    <h3>Gerar novos códigos de recuperação</h3>
    <form data-form="mfa-recuperacao" class="form-grid">
      ${field('Senha atual', 'senha', '', 'password', 'autocomplete="current-password" required')}
      ${field('Código do autenticador ou de recuperação', 'codigo', '', 'text', 'autocomplete="one-time-code" required')}
      <div><button class="btn secondary" ${dis()}>Gerar novos códigos</button></div>
    </form>
    ${m.obrigatorio ? '<p class="muted small">A autenticação em duas etapas é obrigatória para o seu acesso.</p>' :
      `<h3>Desativar</h3><form data-form="mfa-desativar" class="form-grid">
      ${field('Senha atual', 'senha', '', 'password', 'autocomplete="current-password" required')}
      ${field('Código do autenticador ou de recuperação', 'codigo', '', 'text', 'autocomplete="one-time-code" required')}
      <div><button class="btn secondary" ${dis()}>Desativar autenticação</button></div></form>`}`;
}

function renderMfaGate() {
  screen(`<h1>Autenticação em duas etapas</h1>
    <p class="muted">${state.mfa.ativo ? 'Informe o código para continuar.' : 'Configure um aplicativo autenticador para continuar.'}</p>
    ${messages()}${mfaForms(state.mfa, true)}
    <p class="section-space"><button class="link" id="logout">Sair</button></p>`);
}

function securityView() {
  return `<section class="card"><div class="card-head"><div><h2>Autenticação em duas etapas</h2>
    <p class="muted small">Use um aplicativo autenticador, como Google Authenticator, Microsoft Authenticator ou outro aplicativo compatível com TOTP.</p></div></div>
    ${state.mfa ? mfaForms(state.mfa) : ''}</section>`;
}

function safeUrl(value) {
  try {
    const u = new URL(value);
    return u.protocol === 'https:' ? u.href : null;
  } catch { return null; }
}

function chargesView() {
  const f = state.billing;
  if (!f) return '';
  const c = state.me.configuracao;
  const b = c?.faturamento;
  let html = '';
  if (b?.modalidade === 'pre_pago') {
    html += `<section class="card"><div class="card-head"><div><h2>Solicitar recarga</h2>
      <p class="muted small">Valor mínimo de R$ 5,00. O saldo será liberado após a confirmação do pagamento ${state.me.contrato === 2 ? 'pela Acesys' : 'pelo ERP AHR'}.</p></div></div>
      ${f.integracao === 'desativada' ? '<p class="muted">A solicitação de recargas pelo portal ainda não está habilitada. Entre em contato com a equipe AHR.</p>' :
      `<form data-form="recarga" class="form-grid">
        ${field('Valor da recarga (R$)', 'valor', '50.00', 'number', 'min="5" max="10000000" step="0.01" required')}
        <div class="field"><label for="f-recarga-meio">Meio de pagamento</label>
          <select id="f-recarga-meio" disabled><option>${b.meio === 'pix' ? 'Pix' : 'Boleto'}</option></select>
          <input type="hidden" name="meio" value="${esc(b.meio)}"></div>
        <div class="field align-end"><button class="btn" ${dis()}>Solicitar recarga</button></div>
      </form>`}</section>`;
  }

  html += `<section class="card"><div class="card-head"><div><h2>Cobranças</h2>
    <p class="muted small">${state.me.contrato === 2 ? 'Fechamentos mensais e cobranças anteriores.' : 'Recargas, fechamentos mensais e mensalidades.'}</p></div>
    <button class="btn secondary small-btn" data-g="atualizar-faturamento" ${dis()}>Atualizar</button></div>`;
  if (f.divida_estorno_centavos) html += `<p class="alert">Dívida de estorno: ${money(f.divida_estorno_centavos)}.</p>`;
  if (f.credito_proximo_fechamento_centavos) html += `<p class="alert info">Crédito para o próximo fechamento: ${money(f.credito_proximo_fechamento_centavos)}.</p>`;
  if (!f.cobrancas.length) html += '<div class="empty">Nenhuma cobrança registrada.</div>';
  for (const ch of f.cobrancas) {
    let [label, color] = chargeStatuses[ch.status] ?? [ch.status, ''];
    if (ch.local && ch.status === 'solicitada') label = 'Aguardando pagamento à Acesys';
    const e = ch.emissao;
    const open = ['solicitada', 'emitida'].includes(ch.status);
    html += `<article class="charge" data-charge="${esc(ch.id)}">
      <div class="charge-head"><div><strong>${ch.tipo === 'recarga' ? 'Recarga' : `Fechamento até ${esc(date(ch.periodo))}`}</strong>
        <div class="muted small">${esc(date(ch.criado_em))} · ${ch.meio === 'pix' ? 'Pix' : 'Boleto'}${e?.vencimento || ch.vencimento ? ` · Vencimento ${esc(date(e?.vencimento || ch.vencimento))}` : ''}</div></div>
        <div class="actions"><strong>${money(ch.valor_centavos)}</strong><span class="badge ${color}">${esc(label)}</span></div></div>
      ${open && ch.local ? `<p class="small">${esc(ch.instrucoes)}</p>` : ''}
      ${ch.tipo === 'fechamento' ? `<p class="small">Consumo: ${money(ch.consumo_centavos)} · Mensalidade: ${money(ch.mensalidade_centavos)}${ch.credito_centavos ? ` · Crédito aplicado: ${money(ch.credito_centavos)}` : ''}</p>` : ''}
      ${open && e?.pix_emv ? `<p class="small">Pix copia e cola</p><pre class="payment-code">${esc(e.pix_emv)}</pre><button class="btn secondary small-btn" data-copy="${esc(e.pix_emv)}">Copiar Pix</button>` : ''}
      ${open && e?.linha_digitavel ? `<p class="small">Linha digitável do boleto</p><pre class="payment-code">${esc(e.linha_digitavel)}</pre><button class="btn secondary small-btn" data-copy="${esc(e.linha_digitavel)}">Copiar linha digitável</button>` : ''}
      ${open && safeUrl(e?.pdf_url) ? ` <a class="btn secondary small-btn" href="${esc(safeUrl(e.pdf_url))}" target="_blank" rel="noopener noreferrer">Abrir PDF</a>` : ''}
      ${ch.envio && !['enviado', 'cancelado'].includes(ch.envio.status) ? `<p class="small muted">${ch.envio.status === 'conflito' ? 'O ERP AHR informou um conflito no envio desta cobrança.' : 'Envio ao ERP AHR pendente. O portal tentará novamente automaticamente.'}</p>` : ''}
      ${ch.motivo ? `<p class="small muted">Motivo: ${esc(ch.motivo)}</p>` : ''}
      ${state.me.demo && (f.integracao === 'demonstracao' || (f.integracao === 'acesys' && ch.local)) ? `<div class="actions section-space">
        ${open ? `<button class="btn secondary small-btn" data-demo-charge="pagar" data-id="${esc(ch.id)}" ${dis()}>Simular pagamento</button>
        <button class="btn secondary small-btn" data-demo-charge="cancelar" data-id="${esc(ch.id)}" ${dis()}>Simular cancelamento</button>` : ''}
        ${ch.status === 'paga' && !ch.local ? `<button class="btn secondary small-btn" data-demo-charge="nfse" data-id="${esc(ch.id)}" ${dis()}>Simular NFS-e</button>
        <button class="btn secondary small-btn" data-demo-charge="estornar" data-id="${esc(ch.id)}" ${dis()}>Simular estorno</button>` : ''}
      </div>` : ''}
    </article>`;
  }
  html += '</section>';

  html += `<section class="card"><div class="card-head"><div><h2>Fechamento mensal</h2>
    <p class="muted small">O portal fecha automaticamente os períodos encerrados. Você também pode fechar manualmente um período já encerrado.</p></div></div>
    ${f.periodos_pendentes.length ? `<form data-form="fechamento" class="form-grid">
      ${selectField('Período encerrado', 'periodo', f.periodos_pendentes.map((p) => [p.periodo, `${date(p.inicio)} a ${date(p.periodo)}`]), f.periodos_pendentes[0].periodo)}
      <div class="field align-end"><button class="btn secondary" ${dis()}>Fechar período</button></div></form>`
      : '<p class="muted">Nenhum período encerrado aguardando fechamento.</p>'}
  </section>`;

  const r = f.resumo;
  html += `<section class="card"><div class="card-head"><div><h2>Resumo financeiro mensal</h2>
    <p class="muted small">Consumo e estornos de consultas no horário de Brasília.</p></div></div>
    <form data-form="resumo" class="form-grid">
      ${field('Mês', 'mes', r.mes, 'month', 'required')}
      <div class="field align-end actions"><button class="btn secondary" ${dis()}>Ver resumo</button>
      ${f.integracao === 'ativa' ? `<button type="button" class="btn secondary" data-g="enviar-resumo" ${dis()}>Enviar resumo ao ERP</button>` : ''}</div>
    </form>
    <dl class="details">
      <div><dt>Consultas</dt><dd>${esc(r.quantidade)}</dd></div>
      <div><dt>Consumo</dt><dd>${money(r.consumido_centavos)}</dd></div>
      <div><dt>Estornos de consultas</dt><dd>${money(r.estornado_centavos)}</dd></div>
    </dl>
    ${Object.keys(f.franquias).length ? `<h3>Franquias do mês atual</h3><div class="table-wrap"><table>
      <thead><tr><th>Consulta</th><th>Franquia</th><th>Utilizadas ou reservadas</th><th>Restantes</th></tr></thead>
      <tbody>${Object.entries(f.franquias).map(([p, x]) => `<tr><td>${esc(names[p] || p)}</td><td>${x.total}</td><td>${x.utilizadas}</td><td>${x.restantes}</td></tr>`).join('')}</tbody>
    </table></div>` : ''}
    ${f.envios_pendentes.length && state.me.usuario.perfil === 'administrador' ? `<p class="section-space small">${f.envios_pendentes.length} envio(s) ao ERP AHR pendente(s).</p><button class="btn secondary small-btn" data-g="reenviar" ${dis()}>Reenviar ao ERP</button>` : ''}
  </section>`;

  html += `<section class="card"><div class="card-head"><div><h2>Notas fiscais de serviço</h2></div></div>
    ${f.notas_fiscais.length ? `<div class="table-wrap"><table><thead><tr><th>Número</th><th>Referência</th><th>Data</th><th>Valor</th><th>Situação</th></tr></thead>
    <tbody>${f.notas_fiscais.map((n) => {
      const ch = f.cobrancas.find((x) => x.id === n.referencia);
      return `<tr><td>${esc(n.numero)}</td><td>${esc(ch ? (ch.tipo === 'recarga' ? 'Recarga' : `Fechamento até ${date(ch.periodo)}`) : n.referencia)}</td>
      <td>${esc(date(n.criado_em))}</td><td>${money(n.valor_centavos)}</td><td>${n.status === 'cancelada' ? 'Cancelada' : 'Emitida'}</td></tr>`;
    }).join('')}</tbody></table></div>` : '<div class="empty">Nenhuma NFS-e emitida.</div>'}
  </section>`;

  if (state.me.demo && !state.me.integracao_erp && c && (state.me.contrato !== 2 || state.me.operador_acesys)) {
    html += `<section class="card"><div class="card-head"><div><h2>Documentos não cadastrados</h2>
      <p class="muted small">Simule a liberação, pelo ERP AHR, de consultas a documentos que ainda não estão no Acesys.</p></div></div>
      <button class="btn secondary" data-g="demo-documentos" ${dis()}>${c.permitir_nao_cadastrados ? 'Desativar consulta de documentos não cadastrados' : 'Permitir consulta de documentos não cadastrados'}</button>
    </section>`;
  }
  return html;
}

function restrictionOptions(current) {
  const options = [['', 'Todos os cadastros da empresa']];
  const seen = new Set();
  const add = (id, label) => {
    if (id && !seen.has(id)) { seen.add(id); options.push([id, label]); }
  };
  for (const r of [...(state.results ?? []), ...(state.restrictionRecords ?? [])]) {
    if (!r.nao_cadastrado) add(r.cadastro_id, `${r.numero} · ${r.nome} · ${r.cadastro === 'cliente' ? 'Cliente' : 'Fornecedor'}`);
  }
  if (current) add(current, 'Cadastro restrito atual');
  return options;
}

function userSettings(u = {}) {
  return `${selectField('Perfil', 'perfil', Object.entries(profileNames), u.perfil ?? 'cadastral')}
    ${field('Limite diário (R$)', 'limite_diario', u.limite_diario_centavos == null ? '' : (u.limite_diario_centavos / 100).toFixed(2), 'number', 'min="0" step="0.01" placeholder="Sem limite"')}
    ${field('Limite mensal (R$)', 'limite_mensal', u.limite_mensal_centavos == null ? '' : (u.limite_mensal_centavos / 100).toFixed(2), 'number', 'min="0" step="0.01" placeholder="Sem limite"')}
    ${selectField('Acesso aos cadastros', 'cadastro_restrito', restrictionOptions(u.cadastro_restrito), u.cadastro_restrito ?? '')}`;
}

function usersView() {
  const data = state.users ?? { usuarios: [], convites: [] };
  return `<section class="card"><div class="card-head"><div><h2>Convidar usuário</h2>
    <p class="muted small">O convite é válido por 7 dias e pode ser usado uma única vez. Envie o link à pessoa convidada.</p></div></div>
    <form data-form="buscar-restricao" class="form-grid">
      ${selectField('Localizar cadastro para restringir acesso', 'tipo', [['numero_cadastro', 'Número do cadastro'], ['documento', 'CNPJ ou CPF']], 'numero_cadastro')}
      ${field('Número ou documento', 'valor', '', 'text', 'required maxlength="64"')}
      <div class="field align-end"><button class="btn secondary" ${dis()}>Localizar cadastro</button></div>
    </form>
    <form data-form="convidar" class="form-grid">
      ${field('Nome', 'nome', '', 'text', 'required maxlength="200"')}
      ${field('E-mail', 'email', '', 'email', 'required maxlength="254"')}
      ${userSettings()}
      <div class="field align-end"><button class="btn" ${dis()}>Criar convite</button></div>
    </form>
    ${state.invitation ? `<div class="alert success"><strong>Convite criado.</strong><p class="small">Copie e envie este link:</p>
      <pre class="payment-code">${esc(state.invitation)}</pre>
      <button class="btn secondary small-btn" data-copy="${esc(state.invitation)}">Copiar convite</button></div>` : ''}
  </section>
  <section class="card"><div class="card-head"><div><h2>Usuários da empresa</h2></div></div>
    ${data.usuarios.map((u) => `<details class="user-details"><summary><strong>${esc(u.nome)}</strong> · ${esc(u.email)} · ${esc(profileNames[u.perfil])}
      ${u.ativo ? '' : ' · Desativado'}</summary>
      <form data-form="editar-usuario" data-id="${esc(u.id)}" class="form-grid section-space">
        ${field('Nome', 'nome', u.nome, 'text', 'required maxlength="200"')}
        ${selectField('Situação', 'ativo', [['true', 'Ativo'], ['false', 'Desativado']], String(u.ativo))}
        ${userSettings(u)}
        <div class="field align-end"><button class="btn secondary" ${dis()}>Salvar usuário</button></div>
      </form>
      ${u.mfa && u.id !== state.me.usuario.id ? `<button class="btn secondary small-btn" data-reset-mfa="${esc(u.id)}" ${dis()}>Redefinir autenticação em duas etapas</button>` : ''}
    </details>`).join('')}
  </section>
  <section class="card"><div class="card-head"><div><h2>Convites pendentes</h2></div></div>
    ${data.convites.length ? `<div class="table-wrap"><table><thead><tr><th>Nome</th><th>E-mail</th><th>Perfil</th><th>Expira em</th><th></th></tr></thead>
    <tbody>${data.convites.map((i) => `<tr><td>${esc(i.nome)}</td><td>${esc(i.email)}</td><td>${esc(profileNames[i.perfil])}</td>
    <td>${esc(date(i.expira_em))}</td><td><button class="link" data-revoke="${esc(i.id)}" ${dis()}>Revogar</button></td></tr>`).join('')}</tbody></table></div>`
    : '<div class="empty">Nenhum convite pendente.</div>'}
  </section>
  <section class="card"><div class="card-head"><div><h2>Auditoria</h2><p class="muted small">Últimos 200 registros de acesso e alterações.</p></div></div>
    <div class="table-wrap"><table><thead><tr><th>Data</th><th>Usuário</th><th>Ação</th><th>Referência</th></tr></thead>
    <tbody>${(state.audit ?? []).map((a) => `<tr><td class="nowrap">${esc(date(a.criado))}</td><td>${esc(a.usuario || 'Sistema')}</td>
    <td>${esc(a.acao)}</td><td>${esc(a.recurso || '')}</td></tr>`).join('')}</tbody></table></div>
  </section>`;
}

async function loadBilling(month = state.billingMonth) {
  state.billing = await api(`/faturamento${month ? `?mes=${encodeURIComponent(month)}` : ''}`);
  state.billingMonth = state.billing.resumo.mes;
  if (state.me?.contrato === 2) await loadStorage(state.billingMonth);
}

async function loadUsers() {
  [state.users, { auditoria: state.audit }] = await Promise.all([api('/usuarios'), api('/auditoria')]);
}

function parseUserSettings(data) {
  const limit = (name) => data.get(name) === '' || data.get(name) == null ? null : Math.round(Number(data.get(name)) * 100);
  return {
    nome: data.get('nome'), perfil: data.get('perfil'),
    limite_diario_centavos: limit('limite_diario'),
    limite_mensal_centavos: limit('limite_mensal'),
    cadastro_restrito: data.get('cadastro_restrito') || null,
  };
}

async function finishMfa(result) {
  state.enrollment = null;
  if (result.codigos_recuperacao) {
    state.recoveryCodes = result.codigos_recuperacao;
  }
  state.mfa = await api('/auth/mfa');
  if (!state.mfa.pendente) {
    await refresh();
    if (state.recoveryCodes) state.page = 'seguranca';
    else state.notice = 'Autenticação confirmada.';
  }
}

document.addEventListener('submit', (event) => {
  const form = event.target;
  const kind = form.dataset.form;
  if (!kind) return;
  event.preventDefault();
  const data = new FormData(form);
  action(async () => {
    if (kind === 'aceitar-convite') {
      if (data.get('senha') !== data.get('confirmacao')) throw new Error('As senhas não são iguais.');
      await api('/auth/convite', { token: state.inviteToken, senha: data.get('senha') });
      state.inviteToken = null;
      history.replaceState(null, '', location.pathname);
      state.notice = 'Acesso criado. Entre com seu e-mail e senha.';
    } else if (kind.startsWith('mfa-')) {
      const endpoints = {
        'mfa-iniciar': 'iniciar', 'mfa-confirmar': 'confirmar', 'mfa-verificar': 'verificar',
        'mfa-recuperacao': 'recuperacao', 'mfa-desativar': 'desativar',
      };
      const result = await api(`/auth/mfa/${endpoints[kind]}`, Object.fromEntries(data));
      if (kind === 'mfa-iniciar') state.enrollment = result;
      else if (kind === 'mfa-desativar') {
        state.mfa = await api('/auth/mfa');
        state.notice = 'Autenticação em duas etapas desativada.';
      } else await finishMfa(result);
    } else if (kind === 'recarga') {
      state.topupKey ??= crypto.randomUUID();
      const body = { valor_centavos: Math.round(Number(data.get('valor')) * 100), meio: data.get('meio') };
      const signature = JSON.stringify(body);
      if (state.topupSignature && state.topupSignature !== signature) state.topupKey = crypto.randomUUID();
      state.topupSignature = signature;
      await api('/carteira/recargas', body, { 'Idempotency-Key': state.topupKey });
      state.topupKey = null;
      state.topupSignature = null;
      await loadBilling();
      await refresh();
      state.notice = 'Recarga solicitada.';
    } else if (kind === 'fechamento') {
      await api('/faturamento/fechamentos', { periodo: data.get('periodo') });
      await loadBilling();
      await refresh();
      state.ledger = (await api('/carteira/lancamentos')).lancamentos;
      state.notice = 'Período fechado.';
    } else if (kind === 'resumo') {
      await loadBilling(data.get('mes'));
    } else if (kind === 'buscar-restricao') {
      const result = await api('/cadastros/busca', { tipo: data.get('tipo'), valor: data.get('valor') });
      state.restrictionRecords = result.resultados.filter((r) => !r.nao_cadastrado);
      if (!state.restrictionRecords.length) throw new Error('Nenhum cadastro encontrado no Acesys.');
      state.notice = 'Cadastro localizado. Selecione-o no campo de acesso aos cadastros.';
    } else if (kind === 'convidar') {
      const result = await api('/usuarios/convites', { email: data.get('email'), ...parseUserSettings(data) });
      state.invitation = `${location.origin}/#convite=${result.token}`;
      await loadUsers();
    } else if (kind === 'editar-usuario') {
      await api(`/usuarios/${encodeURIComponent(form.dataset.id)}`, {
        ...parseUserSettings(data), ativo: data.get('ativo') === 'true',
      });
      await loadUsers();
      state.notice = 'Usuário atualizado.';
    } else if (kind === 'complementar') {
      state.search = {
        ...state.search, tipo: 'documento',
        uf: data.get('uf') || '', data_nascimento: data.get('data_nascimento') || '',
      };
      await doSearch();
    }
  });
});

document.addEventListener('click', (event) => {
  const t = event.target.closest('button');
  if (!t || t.disabled) return;
  if (t.dataset.copy !== undefined) {
    navigator.clipboard.writeText(t.dataset.copy).then(() => {
      t.textContent = 'Copiado';
    }).catch(() => {
      state.error = 'Não foi possível copiar. Selecione e copie o texto manualmente.';
      render();
    });
  } else if (t.dataset.g) {
    action(async () => {
      switch (t.dataset.g) {
        case 'cancelar-convite':
          state.inviteToken = null;
          history.replaceState(null, '', location.pathname);
          break;
        case 'guardar-codigos':
          state.recoveryCodes = null;
          break;
        case 'atualizar-faturamento':
          await loadBilling();
          await refresh();
          state.ledger = (await api('/carteira/lancamentos')).lancamentos;
          break;
        case 'enviar-resumo': {
          const input = document.querySelector('[data-form="resumo"] [name="mes"]');
          await api('/faturamento/resumo', { mes: input?.value || state.billingMonth });
          await loadBilling();
          state.notice = 'Resumo adicionado à fila de envio ao ERP AHR.';
          break;
        }
        case 'reenviar':
          await api('/faturamento/reenviar', {});
          await loadBilling();
          state.notice = 'Reenvio solicitado.';
          break;
        case 'demo-documentos':
          await api('/demo/documentos', { permitir: !state.me.configuracao.permitir_nao_cadastrados });
          await refresh();
          await loadBilling();
          break;
      }
    });
  } else if (t.dataset.demoCharge) {
    action(async () => {
      await api('/demo/cobranca', { acao: t.dataset.demoCharge, referencia: t.dataset.id });
      await loadBilling();
      await refresh();
      state.ledger = (await api('/carteira/lancamentos')).lancamentos;
      state.notice = state.me.contrato === 2 ? 'Operação simulada concluída.' : 'Evento simulado do ERP AHR recebido.';
    });
  } else if (t.dataset.revoke) {
    action(async () => {
      await api(`/usuarios/convites/${encodeURIComponent(t.dataset.revoke)}/revogar`, {});
      state.invitation = null;
      await loadUsers();
    });
  } else if (t.dataset.resetMfa) {
    if (!confirm('Redefinir a autenticação em duas etapas deste usuário? As sessões dele serão encerradas.')) return;
    action(async () => {
      await api(`/usuarios/${encodeURIComponent(t.dataset.resetMfa)}/redefinir-mfa`, {});
      await loadUsers();
      state.notice = 'Autenticação em duas etapas redefinida.';
    });
  }
});
