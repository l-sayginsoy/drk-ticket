// Erzeugt den persönlichen Zugangsschlüssel für den Claude-Connector.
// Der Schlüssel landet nur im Mac-Schlüsselbund (Eintrag „haustechnik-claude"). In die Zwischenablage holen:
//   security find-generic-password -s haustechnik-claude -w | tr -d '\n' | pbcopy
// In functions/.env steht lediglich sein SHA-256-Wert.
// Neu ausführen = alter Schlüssel ungültig, sobald die Function neu ausgeliefert ist.
//   node scripts/claude-schluessel.mjs
import { randomBytes, createHash } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const datei = new URL('../functions/.env', import.meta.url);
const key = `drk_${randomBytes(32).toString('base64url')}`;
// über die Standardeingabe, damit der Schlüssel nicht in der Prozessliste steht; zuerst, damit sich bei einem Fehler nichts ändert
execFileSync('security', ['-i'], { input: `add-generic-password -U -a claude -s haustechnik-claude -w "Bearer ${key}"\n`, stdio: ['pipe', 'ignore', 'inherit'] });
if (execFileSync('security', ['find-generic-password', '-s', 'haustechnik-claude', '-w'], { encoding: 'utf8' }).trim() !== `Bearer ${key}`) throw new Error('Schlüsselbund hat den Schlüssel nicht gespeichert.');
const alt = existsSync(datei) ? readFileSync(datei, 'utf8').split('\n').filter((z) => z && !z.startsWith('CLAUDE_KEY_HASH=')) : [];
writeFileSync(datei, [...alt, `CLAUDE_KEY_HASH=${createHash('sha256').update(key).digest('hex')}`, ''].join('\n'), { mode: 0o600 });
console.log('Schlüssel liegt im Mac-Schlüsselbund unter „haustechnik-claude".');
console.log('Danach ausliefern: firebase deploy --only functions:claudeConnector --project drk-facility-dashboard');
