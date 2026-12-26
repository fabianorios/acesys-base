import { isProduction, vaultFromEnv } from './security.mjs';
import { createRealProviders, providerMode } from './real-providers.mjs';

export function productionCheck(env, companies = [], { demo = false } = {}) {
  const errors = [];
  const warnings = [];
  if (demo) errors.push('O modo de demonstração não pode ser usado em produção.');
  try {
    if (!vaultFromEnv(env).enabled) errors.push('Defina PORTAL_ENCRYPTION_KEY.');
  } catch (err) { errors.push(err.message); }
  if (env.PORTAL_SECURE_COOKIES !== 'true') errors.push('Defina PORTAL_SECURE_COOKIES=true e publique o portal por HTTPS.');
  if (!env.PORTAL_ERP_SECRET || env.PORTAL_ERP_SECRET.length < 32) {
    errors.push('Defina PORTAL_ERP_SECRET com pelo menos 32 caracteres.');
  }
  if (env.PORTAL_TO_ERP_SECRET && env.PORTAL_TO_ERP_SECRET.length < 32) {
    errors.push('PORTAL_TO_ERP_SECRET deve ter pelo menos 32 caracteres.');
  }
  if (env.PORTAL_ERP_URL) {
    try {
      const u = new URL(env.PORTAL_ERP_URL);
      const local = ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname);
      if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) {
        errors.push('PORTAL_ERP_URL deve usar HTTPS ou um endereço local de loopback.');
      }
    } catch { errors.push('PORTAL_ERP_URL inválida.'); }
  } else {
    warnings.push('PORTAL_ERP_URL não definida: envio de cobranças ao ERP desativado.');
  }
  try {
    const mode = providerMode({ ...env, PORTAL_ENV: 'production' }, false);
    if (mode === 'real') {
      const p = createRealProviders({ env });
      if (!Object.values(p.describe()).some((x) => x.habilitado)) {
        warnings.push('Nenhum fornecedor real está habilitado em PORTAL_PROVIDERS.');
      }
    }
  } catch (err) { errors.push(err.message); }
  if (!companies.length) errors.push('Nenhuma empresa configurada.');
  for (const c of companies) {
    const connection = c.fonte?.conexao;
    if (connection && env[connection.usuario_env]?.trim().toUpperCase() === 'SYSDBA') {
      errors.push(`A empresa ${c.id} usa SYSDBA no Firebird.`);
    }
    const storage = c.fonte?.armazenamento;
    if (!storage) {
      warnings.push(`A empresa ${c.id} não possui fonte.armazenamento: novas consultas ficarão desativadas.`);
    } else {
      const writer = env[storage.usuario_env]?.trim().toUpperCase();
      const reader = env[connection?.usuario_env]?.trim().toUpperCase();
      if (writer === 'SYSDBA') errors.push(`A empresa ${c.id} usa SYSDBA para gravar no Firebird.`);
      if (writer && reader && writer === reader) errors.push(`A empresa ${c.id} deve separar os usuários de leitura e gravação do Firebird.`);
    }
  }
  if (env.PORTAL_PROVIDER_TIMEOUT_MS !== undefined) {
    const n = Number(env.PORTAL_PROVIDER_TIMEOUT_MS);
    if (!Number.isInteger(n) || n < 100 || n > 120000) errors.push('PORTAL_PROVIDER_TIMEOUT_MS deve estar entre 100 e 120000.');
  }
  return { producao: isProduction(env), ok: errors.length === 0, erros: errors, avisos: warnings };
}
