import { randomBytes, randomUUID } from 'node:crypto';
import { fail, hashPassword, verifyPassword, sha256, isMoney } from './util.mjs';
import { base32Encode, matchTotp, PROFILES } from './security.mjs';
import { onlyKeys } from './billing.mjs';

const validString = (v, max = 200) => typeof v === 'string' && v.trim().length > 0 && v.length <= max;

export function initAccounts(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS usuarios_extras (
      usuario_id TEXT PRIMARY KEY REFERENCES usuarios(id),
      ativo INTEGER NOT NULL DEFAULT 1,
      limite_diario INTEGER,
      limite_mensal INTEGER,
      cadastro_restrito TEXT
    );
    CREATE TABLE IF NOT EXISTS mfa (
      usuario_id TEXT PRIMARY KEY REFERENCES usuarios(id),
      segredo TEXT NOT NULL,
      ativo INTEGER NOT NULL DEFAULT 0,
      ultimo_passo INTEGER NOT NULL DEFAULT -1,
      recuperacao TEXT NOT NULL DEFAULT '[]'
    );
    CREATE TABLE IF NOT EXISTS sessoes_mfa (
      token TEXT PRIMARY KEY,
      verificado INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS convites (
      id TEXT PRIMARY KEY,
      empresa_id TEXT NOT NULL REFERENCES empresas(id),
      token TEXT NOT NULL UNIQUE,
      dados TEXT NOT NULL,
      expira INTEGER NOT NULL,
      criado TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS auditoria (
      id TEXT PRIMARY KEY,
      empresa_id TEXT,
      usuario_id TEXT,
      acao TEXT NOT NULL,
      recurso TEXT,
      criado TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS auditoria_empresa ON auditoria(empresa_id,criado);
    CREATE TABLE IF NOT EXISTS segredos (
      nome TEXT PRIMARY KEY,
      dados TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS documentos_avulsos (
      id TEXT PRIMARY KEY,
      empresa_id TEXT NOT NULL REFERENCES empresas(id),
      usuario_id TEXT NOT NULL REFERENCES usuarios(id),
      dados TEXT NOT NULL,
      criado TEXT NOT NULL
    );
  `);
}

export function createAccounts(ctx) {
  const { one, all, run, transaction, vault, companies, now, demo, production, rateLimit } = ctx;

  function audit(cid, uid, action, resource = null) {
    run('INSERT INTO auditoria(id,empresa_id,usuario_id,acao,recurso,criado) VALUES(?,?,?,?,?,?)',
      randomUUID(), cid ?? null, uid ?? null, action, resource == null ? null : String(resource), now());
  }

  function extras(uid) {
    const row = one('SELECT * FROM usuarios_extras WHERE usuario_id=?', uid);
    return {
      ativo: row ? Boolean(row.ativo) : true,
      limite_diario_centavos: row?.limite_diario ?? null,
      limite_mensal_centavos: row?.limite_mensal ?? null,
      cadastro_restrito: row?.cadastro_restrito ? vault.decrypt(row.cadastro_restrito, 'usuarios_extras') : null,
    };
  }

  function enrich(user) {
    return { ...user, ...extras(user.id) };
  }

  function required(user) {
    if (demo || !production) return false;
    return ['administrador', 'completo'].includes(user.perfil);
  }

  function mfaStatus(user, tokenHash) {
    const m = one('SELECT * FROM mfa WHERE usuario_id=?', user.id);
    const s = tokenHash ? one('SELECT verificado FROM sessoes_mfa WHERE token=?', tokenHash) : null;
    const enabled = Boolean(m?.ativo);
    const mandatory = required(user);
    return {
      ativo: enabled,
      obrigatorio: mandatory,
      verificado: Boolean(s?.verificado),
      pendente: (enabled || mandatory) && !s?.verificado,
      codigos_restantes: enabled ? JSON.parse(m.recuperacao).length : 0,
      disponivel: vault.enabled,
    };
  }

  function setVerified(tokenHash) {
    run(`INSERT INTO sessoes_mfa(token,verificado) VALUES(?,1)
      ON CONFLICT(token) DO UPDATE SET verificado=1`, tokenHash);
  }

  function verifyCode(uid, code) {
    const m = one('SELECT * FROM mfa WHERE usuario_id=?', uid);
    if (!m) return false;
    const secret = vault.decrypt(m.segredo, `mfa:${uid}`);
    if (typeof code !== 'string') return false;
    const normalized = code.trim();
    const step = matchTotp(secret, normalized, Date.parse(now()), Number(m.ultimo_passo));
    if (step !== null) {
      run('UPDATE mfa SET ultimo_passo=? WHERE usuario_id=?', step, uid);
      return true;
    }
    if (m.ativo) {
      const codes = JSON.parse(m.recuperacao);
      const hash = sha256(normalized.toUpperCase().replace(/[\s-]/g, ''));
      const index = codes.indexOf(hash);
      if (index >= 0) {
        codes.splice(index, 1);
        run('UPDATE mfa SET recuperacao=? WHERE usuario_id=?', JSON.stringify(codes), uid);
        audit(null, uid, 'mfa.codigo_recuperacao', uid);
        return true;
      }
    }
    return false;
  }

  function recoveryCodes(uid) {
    const codes = Array.from({ length: 10 }, () => {
      const s = randomBytes(8).toString('hex').toUpperCase();
      return `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8, 12)}-${s.slice(12)}`;
    });
    run('UPDATE mfa SET recuperacao=? WHERE usuario_id=?',
      JSON.stringify(codes.map((c) => sha256(c.replaceAll('-', '')))), uid);
    return codes;
  }

  function checkPassword(uid, password) {
    const u = one('SELECT senha FROM usuarios WHERE id=?', uid);
    if (!u || typeof password !== 'string' || password.length > 256 || !verifyPassword(password, u.senha)) {
      fail(403, 'SEM_PERMISSAO', 'Senha incorreta.');
    }
  }

  function mfaRoute(user, method, path, body, tokenHash, rotate) {
    if (method === 'GET' && path === '/api/v1/auth/mfa') return mfaStatus(user, tokenHash);
    if (method !== 'POST' || !path.startsWith('/api/v1/auth/mfa/')) return undefined;
    rateLimit(`mfa:${user.id}`, 10, 5 * 60_000);
    const action = path.slice('/api/v1/auth/mfa/'.length);
    const m = one('SELECT * FROM mfa WHERE usuario_id=?', user.id);

    if (action === 'iniciar') {
      if (!vault.enabled) fail(503, 'CRIPTOGRAFIA_NECESSARIA', 'Configure a chave de criptografia do portal para ativar a autenticação em duas etapas.');
      if (m?.ativo) fail(409, 'MFA_ATIVO', 'A autenticação em duas etapas já está ativa.');
      checkPassword(user.id, body.senha);
      const secret = base32Encode(randomBytes(20));
      run(`INSERT INTO mfa(usuario_id,segredo,ativo,ultimo_passo,recuperacao) VALUES(?,?,0,-1,'[]')
        ON CONFLICT(usuario_id) DO UPDATE SET segredo=excluded.segredo,ativo=0,ultimo_passo=-1,recuperacao='[]'`,
      user.id, vault.encrypt(secret, `mfa:${user.id}`));
      const label = encodeURIComponent(`Acesys:${user.email}`);
      return {
        segredo: secret,
        uri: `otpauth://totp/${label}?secret=${secret}&issuer=Acesys&algorithm=SHA1&digits=6&period=30`,
      };
    }

    if (action === 'confirmar' || action === 'verificar') {
      if (!m || (action === 'confirmar' && m.ativo) || (action === 'verificar' && !m.ativo)) {
        fail(409, 'MFA_INVALIDO', 'Estado da autenticação em duas etapas inválido.');
      }
      const result = transaction(() => {
        if (!verifyCode(user.id, body.codigo)) return null;
        if (action === 'confirmar') {
          run('UPDATE mfa SET ativo=1 WHERE usuario_id=?', user.id);
          // Other sessions must authenticate with the newly enabled second factor.
          run('DELETE FROM sessoes WHERE usuario_id=? AND token<>?', user.id, tokenHash);
          audit(user.empresa_id, user.id, 'mfa.ativado', user.id);
          return { ok: true, codigos_recuperacao: recoveryCodes(user.id) };
        }
        audit(user.empresa_id, user.id, 'mfa.verificado', user.id);
        return { ok: true };
      });
      if (!result) {
        audit(user.empresa_id, user.id, 'mfa.falhou', user.id);
        fail(403, 'MFA_CODIGO_INVALIDO', 'Código inválido ou já utilizado.');
      }
      rotate();
      return result;
    }

    if (action === 'desativar' || action === 'recuperacao') {
      if (!m?.ativo) fail(409, 'MFA_INVALIDO', 'A autenticação em duas etapas não está ativa.');
      if (mfaStatus(user, tokenHash).pendente) fail(403, 'MFA_NECESSARIO', 'Confirme a autenticação em duas etapas.');
      checkPassword(user.id, body.senha);
      if (action === 'desativar' && required(user)) {
        fail(403, 'MFA_OBRIGATORIO', 'A autenticação em duas etapas é obrigatória para este usuário.');
      }
      return transaction(() => {
        if (!verifyCode(user.id, body.codigo)) fail(403, 'MFA_CODIGO_INVALIDO', 'Código inválido ou já utilizado.');
        if (action === 'recuperacao') {
          audit(user.empresa_id, user.id, 'mfa.recuperacao_renovada', user.id);
          return { ok: true, codigos_recuperacao: recoveryCodes(user.id) };
        }
        run('DELETE FROM mfa WHERE usuario_id=?', user.id);
        run('DELETE FROM sessoes WHERE usuario_id=? AND token<>?', user.id, tokenHash);
        audit(user.empresa_id, user.id, 'mfa.desativado', user.id);
        return { ok: true };
      });
    }
    fail(404, 'NAO_ENCONTRADO', 'Recurso não encontrado.');
  }

  function validateSettings(s, current = {}) {
    const out = {
      perfil: s.perfil ?? current.perfil ?? 'cadastral',
      ativo: s.ativo ?? current.ativo ?? true,
      limite_diario_centavos: Object.hasOwn(s, 'limite_diario_centavos') ? s.limite_diario_centavos : current.limite_diario_centavos ?? null,
      limite_mensal_centavos: Object.hasOwn(s, 'limite_mensal_centavos') ? s.limite_mensal_centavos : current.limite_mensal_centavos ?? null,
      cadastro_restrito: Object.hasOwn(s, 'cadastro_restrito') ? s.cadastro_restrito : current.cadastro_restrito ?? null,
    };
    if (!PROFILES.includes(out.perfil)) fail(400, 'ENTRADA_INVALIDA', 'Perfil inválido.');
    if (typeof out.ativo !== 'boolean') fail(400, 'ENTRADA_INVALIDA', 'Situação do usuário inválida.');
    for (const k of ['limite_diario_centavos', 'limite_mensal_centavos']) {
      if (out[k] !== null && !isMoney(out[k])) fail(400, 'ENTRADA_INVALIDA', 'Limite do usuário inválido.');
    }
    if (out.cadastro_restrito === '') out.cadastro_restrito = null;
    if (out.cadastro_restrito !== null) {
      if (!validString(out.cadastro_restrito, 1000)) fail(400, 'ENTRADA_INVALIDA', 'Cadastro restrito inválido.');
      if (out.perfil === 'administrador') fail(400, 'ENTRADA_INVALIDA', 'Um administrador não pode ser restrito a um único cadastro.');
    }
    return out;
  }

  function saveSettings(uid, s) {
    run(`INSERT INTO usuarios_extras(usuario_id,ativo,limite_diario,limite_mensal,cadastro_restrito)
      VALUES(?,?,?,?,?) ON CONFLICT(usuario_id) DO UPDATE SET
      ativo=excluded.ativo,limite_diario=excluded.limite_diario,
      limite_mensal=excluded.limite_mensal,cadastro_restrito=excluded.cadastro_restrito`,
    uid, s.ativo ? 1 : 0, s.limite_diario_centavos, s.limite_mensal_centavos,
    s.cadastro_restrito ? vault.encrypt(s.cadastro_restrito, 'usuarios_extras') : null);
  }

  async function validateRestriction(company, user, settings) {
    if (settings.cadastro_restrito) {
      await ctx.getRegistered(company, settings.cadastro_restrito, user);
    }
  }

  function listUsers(cid) {
    return {
      usuarios: all('SELECT id,email,nome,perfil FROM usuarios WHERE empresa_id=? ORDER BY nome', cid)
        .map((u) => ({ ...u, ...extras(u.id), mfa: Boolean(one('SELECT ativo FROM mfa WHERE usuario_id=?', u.id)?.ativo) })),
      convites: all('SELECT id,dados,expira,criado FROM convites WHERE empresa_id=? AND expira>? ORDER BY criado DESC', cid, Date.parse(now()))
        .map((i) => ({ id: i.id, ...vault.unpack(i.dados, 'convites'), expira_em: new Date(Number(i.expira)).toISOString() })),
    };
  }

  async function userRoute(user, company, method, path, body) {
    if (!path.startsWith('/api/v1/usuarios') && path !== '/api/v1/auditoria') return undefined;
    if (user.perfil !== 'administrador' || user.cadastro_restrito) {
      fail(403, 'SEM_PERMISSAO', 'Somente o administrador da empresa pode gerenciar usuários e consultar a auditoria.');
    }
    const cid = company.id;
    if (method === 'GET' && path === '/api/v1/usuarios') return listUsers(cid);
    if (method === 'GET' && path === '/api/v1/auditoria') {
      return {
        auditoria: all(`SELECT a.id,a.acao,a.recurso,a.criado,u.nome AS usuario
          FROM auditoria a LEFT JOIN usuarios u ON u.id=a.usuario_id
          WHERE a.empresa_id=? ORDER BY a.criado DESC LIMIT 200`, cid),
      };
    }
    if (method === 'POST' && path === '/api/v1/usuarios/convites') {
      onlyKeys(body, ['email', 'nome', 'perfil', 'limite_diario_centavos', 'limite_mensal_centavos', 'cadastro_restrito'], 'Convite');
      if (!validString(body.email, 254) || !/^[^\s@]+@[^\s@]+$/.test(body.email)) fail(400, 'ENTRADA_INVALIDA', 'E-mail inválido.');
      if (!validString(body.nome, 200)) fail(400, 'ENTRADA_INVALIDA', 'Informe o nome do usuário.');
      const email = body.email.trim().toLowerCase();
      const settings = validateSettings(body);
      await validateRestriction(company, user, settings);
      return transaction(() => {
        if (one('SELECT id FROM usuarios WHERE email=?', email)) fail(409, 'USUARIO_EXISTENTE', 'Não foi possível convidar este e-mail. Verifique se o usuário já possui acesso.');
        for (const i of all('SELECT id,dados FROM convites WHERE empresa_id=?', cid)) {
          if (vault.unpack(i.dados, 'convites').email === email) run('DELETE FROM convites WHERE id=?', i.id);
        }
        const token = randomBytes(32).toString('hex');
        const id = randomUUID();
        const expires = Date.parse(now()) + 7 * 24 * 3600_000;
        run('INSERT INTO convites(id,empresa_id,token,dados,expira,criado) VALUES(?,?,?,?,?,?)',
          id, cid, sha256(token), vault.pack({ email, nome: body.nome.trim(), ...settings }, 'convites'), expires, now());
        audit(cid, user.id, 'usuario.convidado', id);
        return { id, token, expira_em: new Date(expires).toISOString() };
      });
    }

    const revoke = path.match(/^\/api\/v1\/usuarios\/convites\/([^/]+)\/revogar$/);
    if (method === 'POST' && revoke) {
      const result = run('DELETE FROM convites WHERE id=? AND empresa_id=?', revoke[1], cid);
      if (!Number(result.changes)) fail(404, 'NAO_ENCONTRADO', 'Convite não encontrado.');
      audit(cid, user.id, 'usuario.convite_revogado', revoke[1]);
      return { ok: true };
    }

    const match = path.match(/^\/api\/v1\/usuarios\/([^/]+)(?:\/(redefinir-mfa))?$/);
    if (method === 'POST' && match) {
      const target = one('SELECT * FROM usuarios WHERE id=? AND empresa_id=?', match[1], cid);
      if (!target) fail(404, 'NAO_ENCONTRADO', 'Usuário não encontrado.');
      if (match[2]) {
        if (target.id === user.id) fail(409, 'OPERACAO_INVALIDA', 'Use a página de segurança para gerenciar sua própria autenticação.');
        return transaction(() => {
          run('DELETE FROM mfa WHERE usuario_id=?', target.id);
          run('DELETE FROM sessoes WHERE usuario_id=?', target.id);
          audit(cid, user.id, 'usuario.mfa_redefinido', target.id);
          return { ok: true };
        });
      }
      onlyKeys(body, ['nome', 'perfil', 'ativo', 'limite_diario_centavos', 'limite_mensal_centavos', 'cadastro_restrito'], 'Usuário');
      const current = enrich(target);
      const settings = validateSettings(body, current);
      const nome = body.nome ?? target.nome;
      if (!validString(nome, 200)) fail(400, 'ENTRADA_INVALIDA', 'Nome inválido.');
      if (settings.cadastro_restrito !== current.cadastro_restrito) await validateRestriction(company, user, settings);
      return transaction(() => {
        if (target.perfil === 'administrador' && (!settings.ativo || settings.perfil !== 'administrador')) {
          const others = all("SELECT id FROM usuarios WHERE empresa_id=? AND perfil='administrador' AND id<>?", cid, target.id)
            .filter((u) => extras(u.id).ativo);
          if (!others.length) fail(409, 'ULTIMO_ADMINISTRADOR', 'A empresa precisa manter ao menos um administrador ativo.');
        }
        run('UPDATE usuarios SET nome=?,perfil=? WHERE id=? AND empresa_id=?', nome.trim(), settings.perfil, target.id, cid);
        saveSettings(target.id, settings);
        if (!settings.ativo || settings.perfil !== target.perfil || settings.cadastro_restrito !== current.cadastro_restrito) {
          run('DELETE FROM sessoes WHERE usuario_id=?', target.id);
        }
        audit(cid, user.id, 'usuario.alterado', target.id);
        return { ok: true };
      });
    }
    fail(404, 'NAO_ENCONTRADO', 'Recurso não encontrado.');
  }

  function acceptInvitation(body) {
    onlyKeys(body, ['token', 'senha'], 'Convite');
    if (typeof body.token !== 'string' || !/^[a-f0-9]{64}$/.test(body.token)) {
      fail(400, 'CONVITE_INVALIDO', 'Convite inválido ou expirado.');
    }
    if (typeof body.senha !== 'string' || body.senha.length < 8 || body.senha.length > 256) {
      fail(400, 'ENTRADA_INVALIDA', 'A senha deve ter entre 8 e 256 caracteres.');
    }
    return transaction(() => {
      const invitation = one('SELECT * FROM convites WHERE token=?', sha256(body.token));
      if (!invitation || Number(invitation.expira) <= Date.parse(now()) || !companies.has(invitation.empresa_id)) {
        fail(400, 'CONVITE_INVALIDO', 'Convite inválido ou expirado.');
      }
      const data = vault.unpack(invitation.dados, 'convites');
      if (one('SELECT id FROM usuarios WHERE email=?', data.email)) fail(409, 'USUARIO_EXISTENTE', 'Este e-mail já possui acesso.');
      const id = randomUUID();
      run('INSERT INTO usuarios(id,empresa_id,email,nome,senha,perfil) VALUES(?,?,?,?,?,?)',
        id, invitation.empresa_id, data.email, data.nome, hashPassword(body.senha), data.perfil);
      saveSettings(id, validateSettings(data));
      run('DELETE FROM convites WHERE id=?', invitation.id);
      audit(invitation.empresa_id, id, 'usuario.convite_aceito', id);
      return { ok: true };
    });
  }

  return { audit, extras, enrich, mfaStatus, mfaRoute, userRoute, acceptInvitation, saveSettings, validateSettings };
}
