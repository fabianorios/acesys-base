import { backup, restore, migrate } from '../src/backup.mjs';

const [command, a, b] = process.argv.slice(2);
const current = process.env.PORTAL_DATABASE_URL || process.env.PORTAL_DB;

try {
  if (command === 'backup' && a) {
    const source = b || current;
    if (!source) throw new Error('Defina PORTAL_DB ou PORTAL_DATABASE_URL.');
    await backup(source, a);
    console.log('Backup criptografado criado.');
  } else if (command === 'restaurar' && a && b) {
    console.log(JSON.stringify(await restore(a, b)));
  } else if (command === 'migrar' && a) {
    const target = b || process.env.PORTAL_DATABASE_URL;
    if (!target) throw new Error('Informe o banco de destino ou defina PORTAL_DATABASE_URL.');
    console.log(JSON.stringify(await migrate(a, target), null, 2));
  } else {
    throw new Error([
      'Uso:',
      '  node scripts/banco.mjs backup ARQUIVO [ORIGEM]',
      '  node scripts/banco.mjs restaurar ARQUIVO DESTINO',
      '  node scripts/banco.mjs migrar ORIGEM [DESTINO]',
      'Origem e destino podem ser um arquivo SQLite ou uma URL postgresql://.',
    ].join('\n'));
  }
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
}
