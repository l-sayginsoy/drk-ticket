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
4. In Claude am Computer (am Handy geht das Hinzufügen nicht, das Benutzen schon): Einstellungen → Connectors → eigenen Connector hinzufügen
   - Adresse: `https://europe-west3-drk-facility-dashboard.cloudfunctions.net/claudeConnector`
   - Anmeldung über Kopfzeile (Request Header): Name `Authorization`, Wert = Schlüssel (`Bearer drk_…`). Erst die Adresse eintragen, dann den Schlüssel holen: `security find-generic-password -s haustechnik-claude -w | tr -d '\n' | pbcopy`
5. Testen mit „Was ist überfällig?“ (liest nur).

Schlüssel verloren oder Handy weg: Schritt 1 und `firebase deploy --only functions:claudeConnector …` wiederholen, der alte ist damit ungültig.

## Technik

- `functions/claudeConnector.js` (MCP-Server, zustandslos), `functions/ticketLogik.js` (Zuweisung, Kategorie, Werktage als Kopie aus `App.tsx`)
- Test: `scripts/test-claude.mjs`, Anleitung im Kopf der Datei. Er vergleicht die Regeln auch mit `App.tsx`.
- Listenabfragen nicht in Transaktionen verschieben, die Enterprise-Edition im Emulator lehnt sie ab.
