# Lernkiste

Lern-App mit Multiple-Choice-Aufgaben, Accounts, Punkten, Streaks und Bestenliste – gebaut fürs iPad
(als Web-App zum Home-Bildschirm hinzufügen).

- `index.html` – die ganze App (Vanilla JS, ES-Module, kein Build-Schritt)
- `manifest.json`, `icons/` – installierbar als Web-App
- `supabase/schema.sql` – Referenzschema (Auth, Tabellen, RLS, RPCs)
- `tests/e2e.cjs` – Browser-Test gegen ein nachgebautes Supabase-Backend

Lokal starten: `python3 -m http.server 3000` und http://localhost:3000 öffnen.
Hosting: den Ordner statisch ausliefern (Vercel, Netlify oder GitHub Pages) und in Supabase unter
*Auth → URL Configuration* die Site URL auf die Hosting-Adresse setzen.

Details und Sicherheitsregeln stehen in [CLAUDE.md](CLAUDE.md).
