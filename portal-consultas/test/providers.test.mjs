import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRealProviders, providerMode } from '../src/real-providers.mjs';
import { demoCompanies } from '../src/demo.mjs';

const [company, person] = [demoCompanies()[0].fonte.registros[0], demoCompanies()[0].fonte.registros[2]];
const credentials = {
  PORTAL_BIGDATACORP_ACCESS_TOKEN: 'access',
  PORTAL_BIGDATACORP_TOKEN_ID: 'token-id',
  PORTAL_GETBYTE_API_KEY: 'getbyte',
  PORTAL_DIRECTDATA_TOKEN: 'direct',
  PORTAL_APIBRASIL_TOKEN: 'apibrasil',
};
const allProviders = 'minhareceita,opencnpj,bigdatacorp,getbyte,directdata,apibrasil';
const json = (data, status = 200) => new Response(JSON.stringify(data), { status });

function setup(fetch, extra = {}) {
  const attempts = [];
  const p = createRealProviders({
    env: { ...credentials, PORTAL_PROVIDERS: allProviders, ...extra },
    fetch,
    recordAttempt: (a) => attempts.push({ ...a }),
    finishAttempt: (a) => Object.assign(attempts.find((x) => x.id === a.id), a),
  });
  return { p, attempts };
}
const context = { empresa_id: 'alfa', consulta_id: 'c1' };

test('fornecedores reais ficam desativados por padrão e produção não usa simulação', async () => {
  let calls = 0;
  const p = createRealProviders({ env: credentials, fetch: async () => { calls++; } });
  assert.equal(p.available('serasa', company, 'alfa'), false);
  await assert.rejects(p.consultar('serasa', company, context), { kind: 'indisponivel' });
  assert.equal(calls, 0);
  assert.equal(providerMode({ NODE_ENV: 'production' }), 'real');
  assert.equal(providerMode({ PORTAL_PROVIDERS: allProviders }, true), 'simulado');
  assert.equal(providerMode({}), 'simulado');
  assert.throws(() => providerMode({ PORTAL_ENV: 'production', PORTAL_PROVIDER_MODE: 'simulado' }));
});

test('adaptadores enviam as requisições documentadas e registram custos', async () => {
  const cases = [
    ['receita_cnpj_base', company, { cnpj: company.documento, descricao_situacao_cadastral: 'Ativa', razao_social: 'Empresa' },
      (u) => assert.equal(u, `https://minhareceita.org/${company.documento}`), 'Minha Receita'],
    ['receita_cnpj', company, { Status: { ondemand_rf_status_company: [{ Code: 0 }] }, Result: [{ OnlineCertificates: [{ BaseStatus: 'ATIVA', AdditionalOutputData: { OfficialName: 'Empresa' } }] }] },
      (u, i) => { assert.equal(u, 'https://plataforma.bigdatacorp.com.br/ondemand'); assert.equal(i.headers.AccessToken, 'access'); assert.equal(JSON.parse(i.body).Datasets, 'ondemand_rf_status_company'); }, 'BigDataCorp'],
    ['receita_cpf', person, { Status: { ondemand_rf_status_person: [{ Code: 0 }] }, Result: [{ OnlineCertificates: [{ BaseStatus: 'REGULAR' }] }] },
      (u, i) => assert.match(JSON.parse(i.body).q, /birthdate\{14\/05\/1988\}/), 'BigDataCorp'],
    ['sintegra', company, { Status: { ondemand_sintegra_company: [{ Code: 0 }] }, Result: [{ SintegraData: { State: 'SP', Entries: [{ StateRegistration: '123', Status: 'HABILITADA' }] } }] },
      (u, i) => assert.match(JSON.parse(i.body).q, /uf\{SP\}/), 'BigDataCorp'],
    ['serasa', company, { data: { bases: { serasa: { situacao: 'nada_consta', ocorrencias: 0, valor_total: 0 } }, scores: [{ base: 'serasa', valor: 700 }] } },
      (u, i) => { assert.equal(u, 'https://gateway.getbyte.co/api/v1/credito/serasa'); assert.equal(i.headers.Authorization, 'Bearer getbyte'); assert.deepEqual(JSON.parse(i.body), { document: company.documento }); }, 'getByte'],
    ['protestos', company, { retorno: { documentoConsultado: company.documento, constamProtestos: true, numeroTotalProtestos: 1, valorTotalProtestos: 35.5, protestos: [{ estado: 'SP', cartorios: [{ cidade: 'São Paulo', titulos: [{ dataProtesto: '2026-10-02', valorProtestado: 35.5 }] }] }] } },
      (u) => { const url = new URL(u); assert.equal(url.pathname, '/api/ProtestosOnline'); assert.equal(url.searchParams.get('CNPJ'), company.documento); }, 'Direct Data'],
    ['spc', company, { error: false, data: { spcTerceirosPF: { resumoConsulta: { spc: { quantidadeTotal: 0, valorTotal: 0 } } } } },
      (u, i) => { assert.equal(u, 'https://gateway.apibrasil.io/api/v2/consulta/cnpj/credits'); assert.equal(JSON.parse(i.body).tipo, 'spc-terceiros-pj'); }, 'APIBrasil'],
    ['quod', company, { data: { bases: { quod: { situacao: 'consta', ocorrencias: 1, valor_total: 10 } } } },
      (u) => assert.equal(u, 'https://gateway.getbyte.co/api/v1/credito/quod'), 'getByte'],
    ['boa_vista', person, { data: { bases: { boa_vista: { situacao: 'nada_consta', ocorrencias: 0 } } } },
      (u, i) => { assert.equal(u, 'https://gateway.getbyte.co/api/v1/credito/boa-vista'); assert.deepEqual(JSON.parse(i.body), { cpf: person.documento }); }, 'getByte'],
    ['boa_vista', company, { Status: { partner_boavista_credit_score_company: [{ Code: 0 }] }, Result: [{ CreditData: [{ Origin: 'BoaVista', TotalCount: 0, TotalDebts: 0 }] }] },
      (u, i) => { assert.equal(u, 'https://plataforma.bigdatacorp.com.br/marketplace'); assert.equal(JSON.parse(i.body).Datasets, 'partner_boavista_credit_score_company'); }, 'BigDataCorp'],
  ];
  for (const [product, record, body, verify, name] of cases) {
    let calls = 0;
    let verificationError;
    const { p, attempts } = setup(async (u, i) => {
      calls++;
      try { verify(u, i); } catch (err) { verificationError = err; throw err; }
      assert.equal(i.redirect, 'error');
      return json(body);
    }, { PORTAL_PROVIDER_COSTS: JSON.stringify({ getbyte: { boa_vista: 500 } }) });
    let result;
    try { result = await p.consultar(product, record, context); }
    catch (err) { throw verificationError ?? new Error(`${product}: ${err.message}`, { cause: err }); }
    assert.equal(result.fornecedor, name);
    assert.equal(result.simulado, false);
    assert.equal(calls, 1);
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0].status, 'sucesso');
    if (product === 'serasa') assert.equal(attempts[0].custo, 790);
    if (product === 'protestos') assert.equal(result.dados.valor_total_centavos, 3550);
  }
});

test('alternativa somente antes do processamento; tempo esgotado e respostas inválidas são incertos', async () => {
  const open = { cnpj: company.documento, situacao_cadastral: 'ATIVA', razao_social: 'Empresa' };
  let calls = [];
  let s = setup(async (u) => {
    calls.push(u);
    if (u.includes('minhareceita')) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    return json(open);
  });
  assert.equal((await s.p.consultar('receita_cnpj_base', company, context)).fornecedor, 'OpenCNPJ');
  assert.deepEqual(s.attempts.map((a) => a.status), ['antes_processamento', 'sucesso']);

  for (const response of [
    async () => json({}, 500),
    async () => json({ cnpj: '00000000000000', descricao_situacao_cadastral: 'ATIVA', razao_social: 'Outra' }),
    async () => new Promise(() => {}),
  ]) {
    calls = [];
    s = setup(async (u) => { calls.push(u); return response(); }, { PORTAL_PROVIDER_TIMEOUT_MS: '20' });
    await assert.rejects(s.p.consultar('receita_cnpj_base', company, context), { kind: 'incerto' });
    assert.equal(calls.length, 1);
    assert.equal(s.attempts[0].status, 'incerto');
  }

  calls = [];
  s = setup(async (u) => { calls.push(u); return json({}, 503); });
  await assert.rejects(s.p.consultar('serasa', company, context), { kind: 'incerto' });
  assert.equal(calls.length, 1);
  assert.equal(s.attempts[0].custo, 790);

  // A more expensive alternative requires an explicit cost limit.
  calls = [];
  s = setup(async (u) => { calls.push(u); return json({}, 401); });
  await assert.rejects(s.p.consultar('protestos', company, context), { kind: 'antes_processamento' });
  assert.equal(calls.length, 1);
  assert.equal(s.attempts[0].custo, 0);
});

test('mapeamento configurável exige HTTPS e valida a resposta', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'portal-mapping-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'providers.json');
  const mapping = {
    fornecedores: {
      direto: {
        nome: 'Birô direto', custos_centavos: { spc: 100 },
        consultas: {
          spc: {
            url: 'https://fornecedor.example/consulta', metodo: 'POST',
            cabecalhos_env: { Authorization: 'TOKEN_DIRETO' },
            prefixos_cabecalhos: { Authorization: 'Bearer ' },
            corpo: { documento: '${documento}' }, atualidade: 'consulta_atual',
            resposta: { sucesso: { caminho: 'ok', valores: [true] }, documento: 'documento', campos: { quantidade_pendencias: 'dados.total' } },
          },
        },
      },
    },
    ordem: { spc: ['direto'] },
  };
  writeFileSync(file, JSON.stringify(mapping));
  const { p } = setup(async (u, i) => {
    assert.equal(i.headers.Authorization, 'Bearer secreto');
    assert.deepEqual(JSON.parse(i.body), { documento: company.documento });
    return json({ ok: true, documento: company.documento, dados: { total: 2 } });
  }, { PORTAL_PROVIDERS: 'direto', PORTAL_PROVIDERS_CONFIG: file, TOKEN_DIRETO: 'secreto' });
  assert.equal((await p.consultar('spc', company, context)).dados.quantidade_pendencias, 2);
  mapping.fornecedores.direto.consultas.spc.url = 'http://fornecedor.example/consulta';
  writeFileSync(file, JSON.stringify(mapping));
  assert.throws(() => createRealProviders({ env: { PORTAL_PROVIDERS_CONFIG: file } }), /HTTPS/);
});
