# Bioladen.de – Großstadt-PLZ (sequenziell, Details-Click)

- Besucht `https://www.bioladen.de/bio-haendler-suche`
- Trägt nacheinander PLZ aus `./data/plz_cities.txt` ein (Datei frei erweiterbar)
- Klickt bei jedem Ergebnis auf **Details** und extrahiert Kontaktinfos
- **1024 MB**, **sequentiell (eine Seite, ein Tab)**

## Input-Beispiel
```json
{ "radiusKm": 25, "deduplicateBy": "detailUrl", "useKvPlz": false, "maxCities": 9999 }
```

## PLZ-Datei erweitern
- Repo: `./data/plz_cities.txt` (eine PLZ pro Zeile, `#` = Kommentar)
- Oder im Run: KV-Store → key `plz_cities.txt` hochladen; `useKvPlz: true`
