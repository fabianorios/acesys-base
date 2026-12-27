import { readFileSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.mjs';
import { validateFirebird } from './acesys.mjs';
import { isProduction } from './security.mjs';
import { productionCheck } from './production.mjs';

const portalDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const demo = args.includes('--demo');

function loadCompanies() {
  if (demo) return undefined;
  if (!process.env.PORTAL_CONFIG) {
    throw new Error('Defina PORTAL_CONFIG com o arquivo de configuração ou execute npm run demo.');
  }
  const config = JSON.parse(readFileSync(resolve(process.env.PORTAL_CONFIG), 'utf8'));
  if (!Array.isArray(config.empresas) || !config.empresas.length) throw new Error('A configuração precisa conter empresas.');
  for (const c of config.empresas) {
    if (c.fonte?.tipo !== 'firebird') throw new Error(`A empresa ${c.id} precisa usar Firebird fora do modo demo.`);
    validateFirebird(c.fonte);
  }
  return config.empresas;
}

async function main() {
  const companies = loadCompanies();
  const host = process.env.PORTAL_HOST ?? '127.0.0.1';
  const port = Number(process.env.PORTAL_PORT ?? 3200);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORTAL_PORT inválida.');
  if (demo && !['127.0.0.1', '::1', 'localhost'].includes(host)) {
    throw new Error('O modo demo deve escutar somente no endereço local.');
  }
  const secureCookies = process.env.PORTAL_SECURE_COOKIES === 'true';
  if (!demo && !['127.0.0.1', '::1', 'localhost'].includes(host) && !secureCookies) {
    throw new Error('Para escutar fora do endereço local, use HTTPS e PORTAL_SECURE_COOKIES=true.');
  }
  if (isProduction(process.env) || args[0] === 'verificar-producao') {
    const check = productionCheck(process.env, companies ?? [], { demo });
    for (const warning of check.avisos) console.warn(`Aviso: ${warning}`);
    if (!check.ok) throw new Error(`Configuração de produção inválida:\n- ${check.erros.join('\n- ')}`);
    if (args[0] === 'verificar-producao') {
      console.log('Configuração de produção válida.');
      return;
    }
  }
  const dbPath = resolve(process.env.PORTAL_DB ?? join(portalDir, 'data', demo ? 'demo.sqlite' : 'portal.sqlite'));
  const financialCommands = ['confirmar-pagamento', 'estornar-consulta', 'fechar-mes', 'reenviar-acesys'];
  const maintenanceCommand = ['criar-usuario', 'gravar-segredo', 'remover-segredo', 'retencao', ...financialCommands].includes(args[0]);
  let database;
  if (process.env.PORTAL_DATABASE_URL) {
    const { PostgresDatabase, initializePostgres } = await import('./postgres.mjs');
    const { openDatabase } = await import('./app.mjs');
    database = new PostgresDatabase(process.env.PORTAL_DATABASE_URL, { lock: !maintenanceCommand });
    try {
      initializePostgres(database, openDatabase);
    } catch (err) {
      database.close();
      throw err;
    }
  }
  const app = createApp({
    demo, companies, dbPath, env: process.env,
    ...(database ? { database } : {}),
    erpSecret: process.env.PORTAL_ERP_SECRET || undefined,
    secureCookies,
    recover: !maintenanceCommand,
  });

  if (args[0] === 'criar-usuario') {
    try {
      const email = args[1];
      const empresa_id = args[2];
      const perfil = args[3] ?? 'completo';
      const senha = process.env.PORTAL_USER_PASSWORD;
      if (!email || !empresa_id || !senha) {
        throw new Error('Uso: defina PORTAL_USER_PASSWORD e execute node src/server.mjs criar-usuario EMAIL EMPRESA [administrador|completo|cadastral].');
      }
      app.createUser({ email, empresa_id, perfil, senha });
      console.log('Usuário criado.');
    } finally {
      await app.close();
    }
    return;
  }

  if (financialCommands.includes(args[0])) {
    try {
      let result;
      if (args[0] === 'confirmar-pagamento') {
        const [, empresa, cobranca, pagamento] = args;
        if (!empresa || !cobranca || !pagamento) throw new Error('Uso: node src/server.mjs confirmar-pagamento EMPRESA COBRANCA_ID PAGAMENTO_ID.');
        result = app.billing.confirmLocalPayment(empresa, cobranca, pagamento);
      } else if (args[0] === 'estornar-consulta') {
        const [, empresa, consulta, ...motivo] = args;
        if (!empresa || !consulta || !motivo.length) throw new Error('Uso: node src/server.mjs estornar-consulta EMPRESA CONSULTA_ID MOTIVO.');
        result = await app.refundConsultation(empresa, consulta, motivo.join(' '));
        await app.storage.flush(empresa);
      } else if (args[0] === 'fechar-mes') {
        if (!args[1]) throw new Error('Uso: node src/server.mjs fechar-mes AAAA-MM.');
        result = await app.global.prepare(args[1], { final: true });
        await app.global.flush({ force: true });
        result = { ...result, status: app.global.monthRecord(args[1])?.status };
      } else {
        await app.storage.flush(null, { force: true });
        app.global.retry();
        await app.global.flush({ force: true });
        result = { ok: true };
      }
      console.log(JSON.stringify(result));
    } finally {
      await app.close();
    }
    return;
  }

  if (['gravar-segredo', 'remover-segredo', 'retencao'].includes(args[0])) {
    try {
      if (args[0] === 'retencao') {
        console.log(JSON.stringify(app.retention()));
      } else if (args[0] === 'remover-segredo') {
        app.setSecret(args[1], null);
        console.log('Segredo removido.');
      } else {
        const chunks = [];
        for await (const chunk of process.stdin) chunks.push(chunk);
        const value = Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
        app.setSecret(args[1], value);
        console.log('Segredo gravado com criptografia.');
      }
    } finally {
      await app.close();
    }
    return;
  }

  app.server.listen(port, host, () => {
    app.startBackground();
    console.log(`Portal de consultas ${demo ? '(demonstração)' : ''}: http://${host.includes(':') ? `[${host}]` : host}:${port}`);
  });
  let closing = false;
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, async () => {
      if (closing) return;
      closing = true;
      await app.close();
      process.exit(0);
    });
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
