// Erzeugt den persönlichen Zugangsschlüssel für den Claude-Connector.
// Der Schlüssel landet nur in der Zwischenablage. In functions/.env steht lediglich sein SHA-256-Wert.
// Neu ausführen = alter Schlüssel ungültig, sobald die Function neu ausgeliefert ist.
//   node scripts/claude-schluessel.mjs
import { randomBytes, createHash } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const datei = new URL('../functions/.env', import.meta.url);
const key = `drk_${randomBytes(32).toString('base64url')}`;
execFileSync('pbcopy', { input: `Bearer ${key}` }); // zuerst: ohne Zwischenablage soll sich nichts ändern
const alt = existsSync(datei) ? readFileSync(datei, 'utf8').split('\n').filter((z) => z && !z.startsWith('CLAUDE_KEY_HASH=')) : [];
writeFileSync(datei, [...alt, `CLAUDE_KEY_HASH=${createHash('sha256').update(key).digest('hex')}`, ''].join('\n'), { mode: 0o600 });
console.log('Schlüssel liegt in der Zwischenablage (beginnt mit „Bearer drk_"). Bitte jetzt im Passwort-Manager sichern.');
console.log('Danach ausliefern: firebase deploy --only functions:claudeConnector --project drk-facility-dashboard');
