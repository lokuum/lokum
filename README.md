# Lokum 🏠🌲

> Monitor cen nieruchomości (domy, działki, siedliska) w całej Polsce (16 województw). Śledzenie historii cen, wykrywanie okazji (obniżki cen) i interaktywna mapa ofert.

## Architektura

```
GitHub Actions (cron: codziennie o 4:00 UTC / manual, 4 równoległe shardy)
       │
       ▼
   Scraper (TypeScript + Node.js)
   ├── Otodom (ekstrakcja __NEXT_DATA__ JSON, filtrowanie duplikatów i ghost ID)
   └── Adresowo (oferty bezpośrednie bez pośredników)
       │
       ▼
   Engine (wykrywanie delty cenowej & statusów)
       │
       ▼
   data/ (*.json zminifikowane partycje per województwo i kategoria + summary.json)
       │
       ▼
   Frontend (React 19 + Vite + Tailwind CSS v4 + Dexie.js + Leaflet) → GitHub Pages
   (leniwe ładowanie partycji per zakładka/województwo z cache w IndexedDB)
```

## Struktura projektu

- `shared/` — wspólne typy TypeScript (`PropertyOffer`, `PriceSnapshot`), formatowanie, klasyfikacja siedlisk i definicje geograficzne dla 16 województw (wraz z bounding boxami i kanonikalizacją powiatów).
- `scraper/` — moduł pobierania danych z serwisów Otodom i Adresowo, silnik porównywania cen i narzędzia utrzymania danych (`cleanupData.ts`).
- `data/` — jedyne źródło prawdy dla partycji JSON i `summary.json` (podczas dev/build Vite serwuje i kopiuje je automatycznie do `frontend/dist/data`).
- `frontend/` — statyczna aplikacja SPA (React + Tailwind v4 + Leaflet + Dexie IndexedDB) z dedykowanymi zakładkami na domy, działki, siedliska, największe obniżki i ulubione.

## Uruchomienie lokalnie

```bash
# Instalacja zależności
npm install

# Uruchomienie deweloperskie frontendu
npm run dev

# Uruchomienie scrapera dla testów (np. 1 strona dla woj. lubelskiego)
npm run scrape -- --voivodeship lubelskie --limit 1

# Pełne scrapowanie wszystkich źródeł
npm run scrape

# Czyszczenie i normalizacja danych w data/
npm run clean:data
```
