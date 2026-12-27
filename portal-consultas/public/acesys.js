'use strict';

const providerLabels = {
  minhareceita: 'Minha Receita', opencnpj: 'OpenCNPJ', bigdatacorp: 'BigDataCorp',
  getbyte: 'getByte', directdata: 'Direct Data', apibrasil: 'APIBrasil',
};
const providerLabel = (id) => id ? (providerLabels[id] || id) : '—';
const costMoney = (v) => v == null ? '—' : new Intl.NumberFormat('pt-BR', {
  style: 'currency', currency: 'BRL', minimumFractionDigits: 2, maximumFractionDigits: 6,
}).format(v / 100);

function storageStatusView(c) {
  if (!c.armazenamento || (c.dados_excluidos && c.contrato !== 2)) return '';
  const s = c.armazenamento.status;
  return `<p class="small ${s === 'falhou' ? 'alert' : 'muted'}" data-testid="armazenamento">
    ${s === 'gravado' ? 'Resultados e consumo armazenados no Acesys.'
      : s === 'falhou' ? 'A gravação no Acesys falhou. O portal tentará novamente sem repetir a consulta nem a cobrança.'
      : 'Gravação no Acesys pendente.'}
    ${c.versao_configuracao ? ` Configuração global: versão ${esc(c.versao_configuracao)}.` : ''}
  </p>`;
}

function refundView(c) {
  if (!state.me.operador_acesys || c.contrato !== 2 || c.estornada || c.status === 'em_processamento' ||
      !(c.cobranca?.cobrado_centavos > 0)) return '';
  return `<details class="section-space"><summary>Estornar consulta</summary>
    <form data-acesys-form="estorno" data-id="${esc(c.id)}" class="form-grid section-space">
      ${field('Motivo do estorno', 'motivo', '', 'text', 'required maxlength="1000"')}
      <div class="field align-end"><button class="btn secondary" ${dis()}>Confirmar estorno</button></div>
    </form></details>`;
}

function storageView() {
  const s = state.storage;
  if (!s) return '';
  const canRetry = state.me.operador_acesys || state.me.usuario.perfil === 'administrador';
  return `<section class="card" id="consumo-acesys"><div class="card-head"><div><h2>Consumo mensal no Acesys</h2>
    <p class="muted small">Totais por tipo de consulta registrados no Acesys da sua empresa.</p></div>
    ${s.pendentes ? `<span class="badge amber">${esc(s.pendentes)} gravação(ões) pendente(s)</span>` :
      `<span class="badge ${s.configurado ? 'green' : 'amber'}">${s.configurado ? 'Atualizado' : 'Não configurado'}</span>`}</div>
    <form data-acesys-form="consumo" class="form-grid">
      ${field('Mês', 'mes', s.mes, 'month', 'required')}
      <div class="field align-end actions"><button class="btn secondary" ${dis()}>Ver consumo</button>
      ${s.pendentes && canRetry ? `<button type="button" class="btn secondary" data-acesys="repetir-gravacao" ${dis()}>Repetir gravação</button>` : ''}</div>
    </form>
    ${s.erro ? `<p class="alert">${esc(s.erro)}</p>` : ''}
    ${s.itens?.length ? `<div class="table-wrap"><table class="mobile-table">
      <thead><tr><th>Consulta</th><th>Versão</th><th>Pagas</th><th>Franquia</th><th>Estornadas</th><th>Reutilizadas</th><th>Falhas</th><th>Valor</th></tr></thead>
      <tbody>${s.itens.map((i) => `<tr><td>${esc(names[i.produto] || i.produto)}</td><td>${esc(i.versao_configuracao)}</td>
        <td>${esc(i.quantidade)}</td><td>${esc(i.franquia)}</td><td>${esc(i.quantidade_estornada)}</td>
        <td>${esc(i.cache)}</td><td>${esc(i.falhas)}</td><td class="nowrap">${money(i.valor_cliente_centavos - i.valor_estornado_centavos)}</td></tr>`).join('')}</tbody>
    </table></div>` : s.erro ? '' : '<div class="empty">Nenhum consumo registrado neste mês.</div>'}
  </section>`;
}

function acesysView() {
  const p = state.acesys;
  if (!p) return '<section class="card"><div class="empty">Carregando painel…</div></section>';
  const g = p.configuracao;
  const calc = p.resumo.calculo;
  const current = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit' })
    .format(new Date()).slice(0, 7);
  const closed = p.faturamento.meses.find((m) => m.mes === p.mes);
  let html = `<section class="card"><div class="card-head"><div><h2>Configuração global dos serviços</h2>
    <p class="muted small">Definida no ERP AHR e aplicada a todas as empresas.</p></div>
    ${g ? `<span class="badge ${g.ativo ? 'green' : 'red'}">${g.ativo ? 'Ativa' : 'Suspensa'} · versão ${esc(g.versao)}</span>` : '<span class="badge amber">Aguardando configuração</span>'}</div>
    ${g ? `<div class="table-wrap"><table class="mobile-table"><thead><tr><th>Consulta</th><th>Situação</th><th>Fornecedor</th><th>Custo</th><th>Preço final</th><th>Participação Acesys</th></tr></thead>
    <tbody>${g.produtos.map((x) => `<tr><td>${esc(x.nome)}</td>
      <td><span class="badge ${x.ativo ? 'green' : ''}">${x.ativo ? 'Ativa' : 'Desativada'}</span>${!x.suportado && x.fornecedor ? '<small>Fornecedor ou serviço não suportado pelo portal</small>' : ''}</td>
      <td>${esc(providerLabel(x.fornecedor))}${x.fornecedor_alternativo ? `<small>Alternativo: ${esc(providerLabel(x.fornecedor_alternativo))}</small>` : ''}</td>
      <td class="nowrap">${costMoney(x.custo_centavos)}${x.fornecedor_alternativo && x.custo_alternativo_centavos != null ? `<small>Alternativo: ${costMoney(x.custo_alternativo_centavos)}</small>` : ''}</td><td class="nowrap">${x.preco_centavos == null ? '—' : money(x.preco_centavos)}</td>
      <td>${x.participacao_acesys_percentual == null ? '—' : `${esc(x.participacao_acesys_percentual)}%`}${x.fiscal && g.vigencia_fiscal ? `<small>CBS ${esc(x.fiscal.cbs_percentual)}% · IBS ${esc(x.fiscal.ibs_percentual)}%</small>` : ''}</td></tr>`).join('')}</tbody></table></div>
    ${g.vigencia_fiscal ? `<p class="muted small section-space">Vigência fiscal desde ${esc(date(g.vigencia_fiscal.inicio))}. ${g.vigencia_fiscal.cbs_efetivo ? 'CBS e IBS efetivamente cobrados.' : 'CBS e IBS informativos neste período.'}</p>` : ''}` : ''}
    ${p.agendadas.map((a) => `<p class="muted small">Versão ${esc(a.versao)} agendada para ${esc(date(a.vigente_desde))}.</p>`).join('')}
    ${state.me.integracao_erp ? `<div class="actions section-space"><button class="btn secondary" data-acesys="sincronizar" ${dis()}>Atualizar configuração do ERP AHR</button></div>` : ''}
  </section>`;

  html += `<section class="card" id="faturamento-acesys"><div class="card-head"><div><h2>Faturamento mensal da Acesys</h2>
    <p class="muted small">O ERP AHR recebe somente os totais mensais de todas as empresas e cobra a Acesys.</p></div></div>
    <form data-acesys-form="mes" class="form-grid">
      ${field('Mês', 'mes', p.mes, 'month', 'required')}
      <div class="field align-end"><button class="btn secondary" ${dis()}>Ver mês</button></div>
    </form>
    <dl class="details">
      <div><dt>Vendas aos clientes</dt><dd>${money(calc.vendas_centavos)}</dd></div>
      <div><dt>Participação da Acesys</dt><dd>${money(calc.participacao_acesys_centavos)}</dd></div>
      <div><dt>Mensalidade</dt><dd>${money(calc.mensalidade_centavos)}</dd></div>
      <div><dt>Valor estimado para a AHR</dt><dd>${money(calc.valor_bruto_centavos)}</dd></div>
    </dl>
    ${p.resumo.itens.length ? `<div class="table-wrap"><table class="mobile-table"><thead><tr><th>Consulta</th><th>Versão</th><th>Fornecedor</th><th>Pagas</th><th>Franquia</th><th>Estornadas</th><th>Custo</th></tr></thead>
      <tbody>${p.resumo.itens.map((i) => `<tr><td>${esc(names[i.produto] || i.produto)}</td><td>${esc(i.versao_configuracao)}</td>
      <td>${esc(providerLabel(i.fornecedor))}</td><td>${esc(i.quantidade)}</td><td>${esc(i.franquia)}</td>
      <td>${esc(i.quantidade_estornada)}</td><td>${costMoney(i.custo_centavos)}</td></tr>`).join('')}</tbody></table></div>`
      : '<div class="empty">Nenhum consumo neste mês.</div>'}
    <div class="actions section-space">
      ${g && !closed?.fechado ? `<button class="btn" data-acesys="enviar-mes" ${dis()}>${p.mes < current ? 'Fechar mês e enviar ao ERP AHR' : 'Enviar resumo parcial ao ERP AHR'}</button>` : ''}
      ${closed?.pode_reenviar ? `<button class="btn secondary" data-acesys="reabrir-mes" ${dis()}>Enviar nova revisão do mês</button>` : ''}
      ${p.faturamento.meses.some((m) => m.status !== 'enviado') ? `<button class="btn secondary" data-acesys="reenviar" ${dis()}>Reenviar ao ERP AHR</button>` : ''}
    </div>
  </section>`;

  html += `<section class="card"><div class="card-head"><div><h2>Envios e cobranças da AHR</h2></div></div>
    ${p.faturamento.meses.length ? `<div class="table-wrap"><table class="mobile-table"><thead><tr><th>Mês</th><th>Revisão</th><th>Tipo</th><th>Envio</th></tr></thead>
    <tbody>${p.faturamento.meses.map((m) => `<tr><td>${esc(m.mes)}</td><td>${esc(m.revisao)}</td><td>${m.fechado ? 'Fechamento' : 'Parcial'}</td>
      <td>${m.status === 'enviado' ? '<span class="badge green">Enviado</span>' : m.status === 'conflito' ? '<span class="badge red">Conflito</span>' : '<span class="badge amber">Pendente</span>'}
      ${m.erro ? `<small>${esc(m.erro)}</small>` : ''}</td></tr>`).join('')}</tbody></table></div>` : '<div class="empty">Nenhum resumo enviado.</div>'}
    ${p.faturamento.cobrancas.map((c) => {
      const [label, color] = chargeStatuses[c.status] ?? [c.status, ''];
      return `<article class="charge"><div class="charge-head"><div><strong>${esc(c.referencia)}</strong>
        <div class="muted small">${c.vencimento ? `Vencimento ${esc(date(c.vencimento))}` : 'Aguardando emissão'}${c.nfse ? ` · NFS-e ${esc(c.nfse.numero)} (${esc(c.nfse.status)})` : ''}</div></div>
        <div class="actions"><strong>${money(c.valor_liquido_centavos ?? c.valor_bruto_centavos)}</strong><span class="badge ${color}">${esc(label)}</span></div></div>
        ${c.status === 'emitida' && c.pix_emv ? `<pre class="payment-code">${esc(c.pix_emv)}</pre><button class="btn secondary small-btn" data-copy="${esc(c.pix_emv)}">Copiar Pix</button>` : ''}
        ${c.status === 'emitida' && c.linha_digitavel ? `<pre class="payment-code">${esc(c.linha_digitavel)}</pre>` : ''}
        ${safeUrl(c.pdf_url) ? `<a class="btn secondary small-btn" href="${esc(safeUrl(c.pdf_url))}" target="_blank" rel="noopener noreferrer">Abrir PDF</a>` : ''}
      </article>`;
    }).join('')}
  </section>`;

  html += `<section class="card"><div class="card-head"><div><h2>Cobranças dos clientes finais</h2>
    <p class="muted small">Registre os pagamentos recebidos pela Acesys. Confirme somente pagamentos já recebidos.</p></div></div>
    ${p.cobrancas_clientes.length ? p.cobrancas_clientes.map((c) => {
      const [label, color] = chargeStatuses[c.status] ?? [c.status, ''];
      const open = ['solicitada', 'emitida'].includes(c.status);
      return `<article class="charge"><div class="charge-head"><div><strong>${esc(c.empresa)} · ${c.tipo === 'recarga' ? 'Recarga' : 'Fechamento mensal'}</strong>
        <div class="muted small">${esc(date(c.criado_em))} · ${c.meio === 'pix' ? 'Pix' : 'Boleto'}</div></div>
        <div class="actions"><strong>${money(c.valor_centavos)}</strong><span class="badge ${color}">${esc(label)}</span></div></div>
        ${open ? `<form data-acesys-form="pagamento" data-id="${esc(c.id)}" data-empresa="${esc(c.empresa_id)}" class="form-grid section-space">
          ${field('Identificador do pagamento recebido', 'pagamento_id', '', 'text', 'required maxlength="120"')}
          <div class="field align-end actions"><button class="btn secondary" ${dis()}>Confirmar recebimento</button>
          <button type="button" class="btn secondary" data-acesys="cancelar-cobranca" data-id="${esc(c.id)}" data-empresa="${esc(c.empresa_id)}" ${dis()}>Cancelar cobrança</button></div>
        </form>` : ''}
      </article>`;
    }).join('') : '<div class="empty">Nenhuma cobrança registrada.</div>'}
  </section>`;

  if (state.me.demo) {
    const failure = p.empresas.find((e) => e.id === state.me.empresa.id)?.armazenamento.simulando_falha;
    html += `<section class="card"><div class="card-head"><div><h2>Demonstração</h2>
      <p class="muted small">Simule alterações da configuração global e falhas de gravação.</p></div></div>
      ${!state.me.integracao_erp && g ? `<form data-acesys-form="demo-config" class="form-grid">
        ${selectField('Consulta', 'produto', g.produtos.map((x) => [x.produto, `${x.nome} — ${x.ativo ? 'ativa' : 'desativada'}`]), g.produtos[0]?.produto)}
        ${selectField('Alteração', 'alteracao', [['ativar', 'Ativar consulta'], ['desativar', 'Desativar consulta'], ['preco', 'Alterar preço'], ['participacao', 'Alterar participação da Acesys']], 'ativar')}
        ${field('Novo preço (R$) ou participação (%)', 'valor', '', 'number', 'min="0" max="100000" step="0.01"')}
        <div class="field align-end"><button class="btn secondary" ${dis()}>Aplicar alteração simulada</button></div>
      </form>
      <div class="actions section-space"><button class="btn secondary" data-acesys="suspender" ${dis()}>${g.ativo ? 'Simular suspensão global' : 'Simular reativação global'}</button></div>` : ''}
      <div class="actions section-space"><button class="btn secondary" data-acesys="falha" ${dis()}>${failure ? 'Encerrar falha simulada de gravação' : 'Simular falha de gravação no Acesys'}</button></div>
    </section>`;
  }
  return html;
}

async function loadAcesys(month = state.acesys?.mes) {
  state.acesys = await api(`/acesys/painel${month ? `?mes=${encodeURIComponent(month)}` : ''}`);
}

async function loadStorage(month = state.storage?.mes) {
  if (state.me?.contrato !== 2) return;
  state.storage = await api(`/armazenamento${month ? `?mes=${encodeURIComponent(month)}` : ''}`);
}

document.addEventListener('submit', (event) => {
  const form = event.target;
  const kind = form.dataset.acesysForm;
  if (!kind) return;
  event.preventDefault();
  const data = new FormData(form);
  action(async () => {
    if (kind === 'consumo') {
      await loadStorage(data.get('mes'));
    } else if (kind === 'mes') {
      await loadAcesys(data.get('mes'));
    } else if (kind === 'pagamento') {
      await api('/acesys/pagamentos', {
        empresa_id: form.dataset.empresa, referencia: form.dataset.id, pagamento_id: data.get('pagamento_id'),
      });
      await loadAcesys();
      await refresh();
      state.notice = 'Pagamento registrado.';
    } else if (kind === 'estorno') {
      await api('/acesys/estornos', { consulta_id: form.dataset.id, motivo: data.get('motivo') });
      state.result = await api(`/consultas/${encodeURIComponent(form.dataset.id)}`);
      await refresh();
      state.notice = 'Consulta estornada.';
    } else if (kind === 'demo-config') {
      const body = { acao: 'configurar', produto: data.get('produto') };
      const change = data.get('alteracao');
      if (change === 'ativar' || change === 'desativar') body.ativo = change === 'ativar';
      else {
        if (data.get('valor') === '') throw new Error('Informe o novo valor.');
        if (change === 'preco') body.preco_centavos = Math.round(Number(data.get('valor')) * 100);
        else body.participacao_acesys_percentual = Number(data.get('valor'));
      }
      await api('/acesys/demo', body);
      state.quote = null;
      await loadAcesys();
      await refresh();
      state.notice = 'Configuração global simulada recebida.';
    }
  });
});

document.addEventListener('click', (event) => {
  const t = event.target.closest('button[data-acesys]');
  if (!t || t.disabled) return;
  action(async () => {
    switch (t.dataset.acesys) {
      case 'repetir-gravacao': {
        const result = await api('/armazenamento/reenviar', {});
        await loadStorage();
        await refresh();
        state.notice = result.pendentes ? 'Ainda há gravações pendentes no Acesys.' : 'Gravações no Acesys concluídas.';
        break;
      }
      case 'sincronizar': {
        const result = await api('/acesys/sincronizar', {});
        await loadAcesys();
        await refresh();
        if (result.status === 'indisponivel') throw new Error('O ERP AHR está indisponível. A última configuração válida continua em uso.');
        state.notice = 'Configuração global atualizada.';
        break;
      }
      case 'enviar-mes':
      case 'reabrir-mes': {
        const result = await api('/acesys/faturamento', { mes: state.acesys.mes, reabrir: t.dataset.acesys === 'reabrir-mes' });
        await loadAcesys();
        state.notice = result.status === 'enviado' ? 'Resumo mensal enviado ao ERP AHR.' : 'Resumo mensal aguardando envio ao ERP AHR.';
        break;
      }
      case 'reenviar':
        await api('/acesys/reenviar', {});
        await loadAcesys();
        state.notice = 'Reenvio concluído.';
        break;
      case 'cancelar-cobranca':
        if (!confirm('Cancelar esta cobrança?')) break;
        await api('/acesys/pagamentos', { acao: 'cancelar', empresa_id: t.dataset.empresa, referencia: t.dataset.id });
        await loadAcesys();
        state.notice = 'Cobrança cancelada.';
        break;
      case 'suspender':
        await api('/acesys/demo', { acao: 'configurar', ativo: !state.acesys.configuracao.ativo });
        state.quote = null;
        await loadAcesys();
        await refresh();
        break;
      case 'falha': {
        const enabled = state.acesys.empresas.find((e) => e.id === state.me.empresa.id)?.armazenamento.simulando_falha;
        await api('/acesys/demo', { acao: 'falha_armazenamento', ativo: !enabled });
        await loadAcesys();
        await refresh();
        break;
      }
    }
  });
});
