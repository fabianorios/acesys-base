import { readFileSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.mjs';
import { validateFirebird } from './acesys.mjs';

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
  const dbPath = resolve(process.env.PORTAL_DB ?? join(portalDir, 'data', demo ? 'demo.sqlite' : 'portal.sqlite'));
  const app = createApp({
    demo, companies, dbPath,
    erpSecret: process.env.PORTAL_ERP_SECRET || undefined,
    secureCookies,
    recover: args[0] !== 'criar-usuario',
  });

  if (args[0] === 'criar-usuario') {
    try {
      const email = args[1];
      const empresa_id = args[2];
      const perfil = args[3] ?? 'completo';
      const senha = process.env.PORTAL_USER_PASSWORD;
      if (!email || !empresa_id || !senha) {
        throw new Error('Uso: defina PORTAL_USER_PASSWORD e execute node src/server.mjs criar-usuario EMAIL EMPRESA [completo|cadastral].');
      }
      app.createUser({ email, empresa_id, perfil, senha });
      console.log('Usuário criado.');
    } finally {
      await app.close();
    }
    return;
  }

  app.server.listen(port, host, () => {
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
