# Tickets per Sprache aus Claude + Überfällig-Warnung

Stand 16.12.2026. Seit 16.12.2026 **live** (Schritte 1 bis 3 erledigt, Schritt 4 macht Levent in Claude).

## Was geht

In Claude (Handy, Web, Desktop, Claude Code) sprechen oder tippen:

- „Zimmer 102 Lampe defekt“ → ein Ticket, Bereich Schlosspark wird aus der Nummer erkannt (1xx Schlosspark, 2xx Ebertpark, 3xx Rheinufer, 4xx An den Seen)
- Rundgang am Stück: „Rheinufer. Kommode im Flur muss weg, Fenster sind dreckig, in der Küche Leisten erneuern“ → drei Tickets
- „Sommerfest am 12. Juni im Kleinen Saal, Heiko stellt Stühle, Jessica macht die Deko“ → Veranstaltung und je Person ein Ticket
- „Was ist überfällig?“ → Liste nach Bearbeiter

Person, Priorität und Termin nur nennen, wenn gewünscht. Sonst gelten die Regeln der App. Claude kann nur lesen und neu anlegen, nichts ändern, abschließen oder löschen. Für so angelegte Tickets geht keine Admin-Mail raus (der Admin legt sie ja selbst an).

## Überfällig

- **App:** Techniker und Hauswirtschaft sehen auf jeder Seite einen roten Block mit ihren überfälligen Aufträgen, bis keiner mehr offen ist (`components/OverdueWarning.tsx`).
- **Mail:** Montag bis Freitag 7 Uhr, nicht an Feiertagen, höchstens eine Mail pro Person und Tag (`functions/ueberfaelligMail.js`). Nicht an Abwesende, nie an Melder. Zurückgestellte zählen nicht.

## Ausrollen

1. Schlüssel erzeugen (landet im Mac-Schlüsselbund unter `haustechnik-claude`): `node scripts/claude-schluessel.mjs`
2. Functions: `firebase deploy --only functions:sendBrevoMail,functions:checkBrevoHealth,functions:claudeConnector,functions:ueberfaelligErinnerung --project drk-facility-dashboard`
   (die ersten beiden gehören zu `mail-absichern`, worauf dieser Branch aufbaut, siehe `SICHERHEIT_UMBAU.md` Abschnitt 9)
3. App: `claude-tickets` nach `main` mergen und pushen.
4. In Claude verbinden, siehe unten.

## In Claude verbinden (einmal pro Claude-Konto)

Am Computer, danach geht es mit demselben Claude-Konto auch am Handy. Welches Claude-Konto, ist egal.

1. Einstellungen → Connectors → eigenen Connector hinzufügen, Adresse `https://drk-facility-dashboard.web.app/claude`, sonst nichts ausfüllen
2. „Verbinden“ und mit dem Haustechnik-Konto anmelden (nur Administratoren). Dieses Konto steht als Melder im Ticket.

Anderes Claude-Konto: dort dieselben zwei Schritte. Nach 90 Tagen ohne Benutzung oder nach einem neuen Haustechnik-Passwort einmal neu verbinden.
Handy verloren: Haustechnik-Passwort ändern, spätestens nach 1 Stunde ist der Zugang zu. Konto sperren wirkt sofort.

**Claude Code auf Levents Mac** nutzt stattdessen den Schlüssel aus dem Schlüsselbund (`claude mcp get haustechnik`). Neuer Schlüssel: Schritt 1 und `firebase deploy --only functions:claudeConnector …`, der alte ist damit ungültig.

## Technik

- `functions/claudeConnector.js` (MCP-Server, zustandslos), `functions/ticketLogik.js` (Zuweisung, Kategorie, Werktage als Kopie aus `App.tsx`)
- Anmeldung: `functions/claudeAnmeldung.js` (OAuth mit PKCE), Ablage `claude_auth/` nur mit Hash-Werten, für Browser gesperrt. Rückleitung nur zu claude.ai und claude.com. Claude sieht das Passwort nie.
- Adressen laufen über die Weiterleitungen in `firebase.json`, sie müssen vor `**` stehen.
- Test: `scripts/test-claude.mjs`, Anleitung im Kopf der Datei. Er vergleicht die Regeln auch mit `App.tsx`.
- Listenabfragen nicht in Transaktionen verschieben, die Enterprise-Edition im Emulator lehnt sie ab.
