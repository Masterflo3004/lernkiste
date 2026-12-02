# Lernkiste – Projektspezifikation

Lern-App mit Multiple-Choice-Aufgaben, Accounts, Punkten, Streaks und Bestenliste.
Zielgruppe: Lernende, die vor allem auf dem iPad üben (als Web-App zum Home-Bildschirm hinzugefügt).
UI-Sprache: **Deutsch**. Zeitzone für Tage und Streaks: **Europe/Berlin**.

## Stack

- **Frontend:** eine Datei `index.html` mit Vanilla JS als ES-Module, ohne Build-Schritt.
  `@supabase/supabase-js@2` wird per jsDelivr-ESM geladen. Fonts: Fredoka (Überschriften) und Nunito (Text).
- **Backend:** Supabase (Auth + Postgres + RLS). Kein eigener Server.
- **Hosting:** statisch (Vercel Drop, Netlify oder GitHub Pages). `manifest.json` und die Icons machen die App installierbar.

## Supabase

- Projekt **Lernkiste**, Ref `jzlhjbarhrjzffeguytd`, Region eu-central-1, Organisation WizTech
- URL `https://jzlhjbarhrjzffeguytd.supabase.co`. Der Publishable Key steht in `index.html` und ist öffentlich, das ist so gewollt.
- Das Schema ist eingespielt. Die Referenz liegt in `supabase/schema.sql`. Neue Änderungen kommen als eigene Migrationen dazu, die Datei wird nicht nachträglich umgeschrieben.
- Im Dashboard noch zu setzen: *Auth → URL Configuration → Site URL* = Hosting-Adresse, eigener SMTP-Dienst für echte Nutzer.

## Funktionen (Stand jetzt)

| Bereich | Verhalten |
|---|---|
| Accounts | Registrieren (Benutzername, E-Mail, Passwort mit mind. 8 Zeichen), Anmelden, Passwort vergessen bzw. zurücksetzen, Abmelden, Benutzername ändern. Das Profil wird per Trigger `handle_new_user` angelegt. Links in E-Mails führen immer auf `APP_URL` (GitHub Pages); der Bestätigungslink (`?bestaetigt=1`) zeigt eine eigene Seite „E-Mail bestätigt“ bzw. bei abgelaufenem Link ein Formular für einen neuen Link. |
| Lernen | Thema wählen („Alle“ oder ein Thema), Runde mit 5 zufälligen Aufgaben. Die Antwortreihenfolge wird im Client gemischt. Nach jeder Antwort gibt es Feedback und die Erklärung, am Ende eine Zusammenfassung. Tasten 1–6 wählen eine Antwort, Enter prüft eine Eingabe, → geht weiter. In der Aufgabenliste startet „Lernen“ eine Runde für das Thema. |
| Punkte | 10 pro richtige Antwort, +2 je weiterem Treffer in Folge (maximal +10), +20 für eine fehlerfreie Runde (ab 3 Fragen) |
| Streak | Eine **abgeschlossene** Runde pro Kalendertag. Wird gestern zuletzt gespielt, zählt die Streak weiter, sonst ist sie 0. Die beste Streak wird gespeichert. |
| Bestenliste | Top 50 nach Punkten oder nach aktueller Streak, der eigene Eintrag ist hervorgehoben. Der Rang im Kopf zählt die Profile mit mehr Punkten. |
| Aufgaben | Erstellen, Bearbeiten und Löschen **nur der eigenen** Aufgaben: Thema (vorhandenes wählen oder neues anlegen, 1–40 Zeichen), Frage (3–300 Zeichen), Antworttyp und optionale Erklärung (bis 300 Zeichen). Antworttypen: **Multiple Choice** (2–6 Antworten je 1–140 Zeichen, genau eine richtig), **Zahl** (Wert + Toleranz ±, Komma oder Punkt), **Wort** (1–10 akzeptierte Schreibweisen je 1–60 Zeichen, Groß/Klein egal). „Speichern & nächste“ behält Thema und Typ. Die Liste ist nach Thema gruppiert und durchsuchbar. |
| Profil | Punkte, aktuelle und beste Streak, Trefferquote, Runden, Anzahl eigener Aufgaben, Kalender der letzten 28 Tage |

## Datenmodell

- `profiles` (id = auth.users.id, username, points, streak, best_streak, last_day, answered, correct, rounds)
- `tasks` (id, author_id → profiles, topic, question, kind `choice|number|text`, options text[], correct_index, accepted text[], number_value, tolerance, explanation). `author_id` ist bei Beispielaufgaben null. Check `tasks_kind_fields` prüft die Felder je Typ.
- `rounds` (user_id, task_ids[], answered[], correct, combo, points, finished_at)
- `activity_days` (user_id, day, rounds)
- View `leaderboard` (security_invoker) mit `current_streak`
- RPCs: `start_round(p_topic, p_count)` (liefert auch `kind`), `submit_answer(p_round, p_task, p_choice, p_text)` (`p_choice` für Multiple Choice, `p_text` für Zahl/Wort; liefert `solution`), `my_tasks()`, `username_available(p_name)`
- Migrationen: `supabase/schema.sql` (Ausgangsschema), danach `supabase/migrations/` (`20261202120000_antworttypen.sql`)

## Sicherheitsregeln – nicht aufweichen

1. **Punkte, Streaks, Runden und Lerntage schreibt nur der Server** (`submit_answer`, security definer). Clients haben auf `profiles` nur ein Update-Recht für die Spalte `username`.
2. **Lösungen bleiben geheim:** `anon` und `authenticated` dürfen auf `tasks` nur `id, author_id, topic, question, options, kind, created_at` lesen. `correct_index`, `accepted`, `number_value`, `tolerance` und `explanation` gibt es nur über `submit_answer` (nach der Antwort) oder `my_tasks()` (eigene Aufgaben).
3. `submit_answer` prüft: Die Runde gehört dem Nutzer, ist nicht beendet und jünger als 3 Stunden, die Aufgabe gehört zur Runde und wurde noch nicht beantwortet.
4. Alle security-definer-Funktionen haben `set search_path = ''`. `execute` ist für `public` und `anon` entzogen, außer bei `username_available`.
5. Die Advisor-Warnungen „SECURITY DEFINER function executable“ sind für die vier RPCs gewollt.
6. Nutzerinhalte im Frontend immer mit `esc()` maskieren, bevor sie in HTML landen.

Geprüft per SQL: `anon` kann die Lösungen nicht lesen und keine Runde starten. `authenticated` kann keine Punkte setzen und keine Erklärungen lesen. Eine doppelte Antwort wird abgelehnt.

## Frontend-Aufbau (`index.html`)

- Der globale Zustand liegt in `S`. `render(force)` baut die aktuelle Ansicht neu. Ohne `force` werden Formularansichten (Anmeldung, Aufgaben, Profil) nicht neu gebaut, damit Eingaben erhalten bleiben.
- Routing über den Hash: `#lernen`, `#bestenliste`, `#aufgaben`, `#profil`. Ohne Anmeldung erscheint die Anmeldeansicht.
- Klicks laufen über Event-Delegation auf `data-act`.
- `onAuthStateChange` lädt die Daten per `setTimeout(loadAll)`. Supabase-Aufrufe werden nicht direkt im Callback abgewartet, sonst droht ein Deadlock.
- Design: Karteikarten-Look. Kobaltblau `#1f3fff`, Sonnengelb `#ffc928` für Flamme und Punkte, Koralle für Fehler, Grün für richtig. Hell und Dunkel über `light-dark()`. Safe-Area-Ränder für den iPad-Vollbildmodus.

## Lokal starten

```bash
python3 -m http.server 3000   # http://localhost:3000
```

## Tests

`tests/e2e.cjs` lädt die echte `index.html` in Chromium und ersetzt die Supabase-Endpunkte per Playwright-Route
durch ein nachgebautes Backend (gleiche Punkte-/Streak-Logik wie `submit_answer`). Geprüft werden Registrieren,
Runde, Combo-Punkte, Bestenliste, Aufgaben anlegen/bearbeiten/suchen, Profil, Benutzername, Ab-/Anmelden und `esc()`.

```bash
cd tests && npm install && node e2e.cjs   # Playwright muss installiert sein, Screenshots in tests/shots/
```

## Offene Punkte / nächste Schritte

- [ ] Ende-zu-Ende-Test im Browser gegen das echte Supabase-Projekt (Registrieren → Runde → Bestenliste → Aufgabe anlegen). Der Frontend-Ablauf ist mit `tests/e2e.cjs` gegen ein nachgebautes Backend getestet.
- [ ] In Supabase *Auth → URL Configuration*: Site URL `https://masterflo3004.github.io/lernkiste/`, Redirect URL `https://masterflo3004.github.io/lernkiste/**`
- [ ] Rollen (z. B. `role` in `profiles`: Lernende/Lehrkraft), nur Lehrkräfte legen Aufgaben an
- [ ] Wöchentliche Bestenliste (aus `rounds.finished_at`)
- [ ] Aufgaben melden bzw. moderieren
- [ ] Spaced Repetition: falsch beantwortete Aufgaben häufiger ziehen
- [ ] Limit für Aufgaben pro Nutzer und Rate-Limit für `start_round`
- [ ] Bei weiterem Wachstum: Umzug auf Vite + TypeScript, `index.html` in Module aufteilen
