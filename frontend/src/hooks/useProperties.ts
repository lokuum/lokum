import { useEffect, useMemo, useRef, useState } from 'react';
import type { FilterState, PropertyOffer, PropertyType, SummaryStats, Voivodeship } from 'shared';
import { VOIVODESHIPS } from 'shared';
import { db } from '../db/index.js';
import { parseUrlFilters, syncUrlWithFilters } from '../utils/urlParams.js';

type CategoryKey = 'houses' | 'plots' | 'habitats';

const CATEGORY_TO_TYPE: Record<CategoryKey, PropertyType> = {
  houses: 'house',
  plots: 'plot',
  habitats: 'habitat',
};

const ALL_VOIVODESHIPS: Voivodeship[] = VOIVODESHIPS.map((v) => v.id);
const DATA_BASE = `${import.meta.env.BASE_URL}data`;
const FETCH_CONCURRENCY = 6;

function getRequiredCategories(tab: FilterState['tab']): CategoryKey[] {
  if (tab === 'houses') return ['houses'];
  if (tab === 'plots') return ['plots'];
  if (tab === 'habitats') return ['habitats'];
  return ['houses', 'plots', 'habitats'];
}

async function runWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let nextIndex = 0;

  async function runWorker() {
    while (nextIndex < items.length) {
      const idx = nextIndex++;
      results[idx] = await worker(items[idx]);
    }
  }

  const workers = Array.from({ length: Math.min(limit, items.length) }, () => runWorker());
  await Promise.all(workers);
  return results;
}

async function fetchJsonWithRetry(url: string, retries = 1): Promise<unknown> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url);
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} for ${url}`);
      }
      return await res.json();
    } catch (err) {
      lastErr = err;
      if (attempt < retries) {
        await new Promise((resolve) => setTimeout(resolve, 400));
      }
    }
  }
  throw lastErr;
}

async function loadSinglePartition(
  cat: CategoryKey,
  v: Voivodeship,
  lastUpdated: string | null
): Promise<{ items: PropertyOffer[]; ok: boolean }> {
  const key = `${cat}-${v}`;
  const propType = CATEGORY_TO_TYPE[cat];

  // 1. Spróbuj odczytać z cache Dexie jeśli zgadza się znacznik lastUpdated
  if (lastUpdated) {
    try {
      const meta = await db.meta.get(`part:${key}`);
      if (meta?.value === lastUpdated) {
        const cached = await db.offers
          .where('[propertyType+voivodeship]')
          .equals([propType, v])
          .toArray();
        if (cached.length > 0) {
          return { items: cached.filter((o) => o.status !== 'removed'), ok: true };
        }
      }
    } catch {
      // IndexedDB może być niedostępny (np. tryb prywatny)
    }
  }

  // 2. Pobierz z sieci (z 1 retry) i odśwież cache Dexie
  try {
    const raw = await fetchJsonWithRetry(`${DATA_BASE}/${key}.json`, 1);
    if (!Array.isArray(raw)) {
      throw new Error(`Partition ${key} is not a JSON array`);
    }
    const active = (raw as PropertyOffer[]).filter((o) => o.status !== 'removed');

    if (lastUpdated) {
      try {
        await db.transaction('rw', db.offers, db.meta, async () => {
          await db.offers.where('[propertyType+voivodeship]').equals([propType, v]).delete();
          if (active.length > 0) {
            await db.offers.bulkPut(active);
          }
          await db.meta.put({ key: `part:${key}`, value: lastUpdated });
        });
      } catch {
        // Ignoruj błędy zapisu do cache
      }
    }

    return { items: active, ok: true };
  } catch (err) {
    console.error(`Błąd podczas ładowania partycji ${key}:`, err);
    return { items: [], ok: false };
  }
}

export function useProperties(favorites: Set<string> = new Set()) {
  // 1. Inicjalizacja stanu filtrów oraz wybranej oferty z parametrów URL (query string)
  const [initialUrlState] = useState(() => parseUrlFilters());
  const [filters, setFilters] = useState<FilterState>(initialUrlState.filters);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [summary, setSummary] = useState<SummaryStats | null>(null);
  const [summaryLoaded, setSummaryLoaded] = useState(false);
  const [partitionCache, setPartitionCache] = useState<Map<string, PropertyOffer[]>>(() => new Map());
  const [selectedOffer, setSelectedOffer] = useState<PropertyOffer | null>(null);

  const initialOfferIdRef = useRef<string | null>(initialUrlState.selectedOfferId);
  const deepLinkExpandedRef = useRef(false);
  const loadedKeysRef = useRef<Set<string>>(new Set());
  const previousTabRef = useRef<FilterState['tab']>(initialUrlState.filters.tab);

  // 1. Pobranie globalnego summary.json przy starcie
  useEffect(() => {
    let cancelled = false;
    async function loadSummary() {
      try {
        const sumData = (await fetchJsonWithRetry(`${DATA_BASE}/summary.json`, 1)) as SummaryStats;
        if (!cancelled && sumData && typeof sumData === 'object') {
          setSummary(sumData);
        }
      } catch (err) {
        console.error('Błąd podczas ładowania summary.json:', err);
      } finally {
        if (!cancelled) {
          setSummaryLoaded(true);
        }
      }
    }
    loadSummary();
    return () => {
      cancelled = true;
    };
  }, []);

  // 2. Leniwe ładowanie partycji zależnie od zakładki i wybranego województwa
  useEffect(() => {
    if (!summaryLoaded) return;

    const categories = getRequiredCategories(filters.tab);
    const voivodeships =
      filters.voivodeship === 'all' ? ALL_VOIVODESHIPS : [filters.voivodeship];

    const missing: Array<{ cat: CategoryKey; v: Voivodeship; key: string }> = [];
    for (const cat of categories) {
      for (const v of voivodeships) {
        const key = `${cat}-${v}`;
        if (!loadedKeysRef.current.has(key)) {
          missing.push({ cat, v, key });
        }
      }
    }

    if (missing.length === 0) {
      setLoading(false);
      return;
    }

    let cancelled = false;
    async function fetchMissing() {
      try {
        setLoading(true);
        const lastUpdated = summary?.lastUpdated ?? null;
        const results = await runWithConcurrency(missing, FETCH_CONCURRENCY, async ({ cat, v, key }) => {
          const { items, ok } = await loadSinglePartition(cat, v, lastUpdated);
          return { key, items, ok };
        });

        if (cancelled) return;

        const succeeded = results.filter((r) => r.ok);
        if (succeeded.length > 0) {
          setPartitionCache((prev) => {
            const next = new Map(prev);
            for (const { key, items } of succeeded) {
              next.set(key, items);
              loadedKeysRef.current.add(key);
            }
            return next;
          });
          setError(null);
        } else if (loadedKeysRef.current.size === 0) {
          setError('Nie udało się załadować danych nieruchomości.');
        }
      } catch (err) {
        if (!cancelled) {
          console.error('Błąd podczas ładowania danych nieruchomości:', err);
          if (loadedKeysRef.current.size === 0) {
            setError('Nie udało się załadować danych nieruchomości.');
          }
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    }

    fetchMissing();
    return () => {
      cancelled = true;
    };
  }, [summaryLoaded, summary?.lastUpdated, filters.tab, filters.voivodeship]);

  // Połączenie wszystkich załadowanych partycji bez duplikatów ID
  const allOffers = useMemo(() => {
    const byId = new Map<string, PropertyOffer>();
    for (const list of partitionCache.values()) {
      for (const offer of list) {
        if (offer.status === 'removed') continue;
        if (!byId.has(offer.id)) {
          byId.set(offer.id, offer);
        }
      }
    }
    return Array.from(byId.values());
  }, [partitionCache]);

  // Filtrowanie i sortowanie po stronie klienta
  const filteredOffers = useMemo(() => {
    return allOffers.filter((item) => {
      if (item.status === 'removed') return false;

      // 1. Filtr zakładki: domy vs działki vs siedliska vs tylko okazje vs ulubione
      if (filters.tab === 'houses' && item.propertyType !== 'house') return false;
      if (filters.tab === 'plots' && item.propertyType !== 'plot') return false;
      if (filters.tab === 'habitats' && item.propertyType !== 'habitat') return false;
      if (filters.tab === 'drops' && item.priceChangeAmount >= 0 && item.status !== 'price_drop') return false;
      if (filters.tab === 'favorites' && !favorites.has(item.id)) return false;

      // Filtr ulubionych (jako przełącznik)
      if (filters.onlyFavorites && !favorites.has(item.id)) return false;

      // 2. Filtr województwa
      if (filters.voivodeship !== 'all' && item.voivodeship !== filters.voivodeship) return false;

      // 3. Filtr powiatu
      if (filters.county && item.county?.toLowerCase() !== filters.county.toLowerCase()) return false;

      // 4. Filtr strefy przygranicznej
      if (filters.onlyNearBorder && !item.isNearBorder) return false;

      // 5. Filtr obniżek cen
      if (filters.onlyPriceDrops && item.priceChangeAmount >= 0 && item.status !== 'price_drop') return false;

      // 6. Filtr ofert bezpośrednich
      if (filters.onlyDirectOwner && !item.isDirectOwner) return false;

      // 7. Filtr źródła
      if (filters.source && filters.source !== 'all' && item.source !== filters.source) return false;

      // 8. Zakres cen całkowitych
      if (filters.minPrice != null && item.currentPrice < filters.minPrice) return false;
      if (filters.maxPrice != null && item.currentPrice > filters.maxPrice) return false;

      // 9. Zakres ceny za m²
      if (filters.minPricePerM2 != null && item.currentPricePerM2 < filters.minPricePerM2) return false;
      if (filters.maxPricePerM2 != null && item.currentPricePerM2 > filters.maxPricePerM2) return false;

      // 10. Powierzchnia domu / działki
      if (filters.minArea != null && item.areaM2 < filters.minArea) return false;
      if (filters.maxArea != null && item.areaM2 > filters.maxArea) return false;

      // 11. Wielkość działki przydomowej (dla domów)
      if (filters.minPlotArea != null && (item.plotAreaM2 == null || item.plotAreaM2 < filters.minPlotArea)) return false;
      if (filters.maxPlotArea != null && item.plotAreaM2 != null && item.plotAreaM2 > filters.maxPlotArea) return false;

      // 12. Wyszukiwarka tekstowa
      if (filters.searchQuery && filters.searchQuery.trim() !== '') {
        const q = filters.searchQuery.toLowerCase().trim();
        const matchesTitle = item.title.toLowerCase().includes(q);
        const matchesCity = item.city.toLowerCase().includes(q);
        const matchesCounty = item.county?.toLowerCase().includes(q) || false;
        const matchesStreet = item.street?.toLowerCase().includes(q) || false;
        if (!matchesTitle && !matchesCity && !matchesCounty && !matchesStreet) return false;
      }

      return true;
    });
  }, [allOffers, filters, favorites]);

  // Sortowanie
  const sortedOffers = useMemo(() => {
    const list = [...filteredOffers];
    switch (filters.sortBy) {
      case 'price_asc':
        return list.sort((a, b) => a.currentPrice - b.currentPrice);
      case 'price_desc':
        return list.sort((a, b) => b.currentPrice - a.currentPrice);
      case 'price_m2_asc':
        return list.sort((a, b) => a.currentPricePerM2 - b.currentPricePerM2);
      case 'price_m2_desc':
        return list.sort((a, b) => b.currentPricePerM2 - a.currentPricePerM2);
      case 'area_asc':
        return list.sort((a, b) => a.areaM2 - b.areaM2);
      case 'area_desc':
        return list.sort((a, b) => b.areaM2 - a.areaM2);
      case 'plot_area_asc':
        return list.sort((a, b) => (a.plotAreaM2 || 0) - (b.plotAreaM2 || 0));
      case 'plot_area_desc':
        return list.sort((a, b) => (b.plotAreaM2 || 0) - (a.plotAreaM2 || 0));
      case 'drop_percent_desc':
        return list.sort((a, b) => a.priceChangePercent - b.priceChangePercent);
      case 'newest':
      default:
        return list.sort((a, b) => new Date(b.firstSeenAt).getTime() - new Date(a.firstSeenAt).getTime());
    }
  }, [filteredOffers, filters.sortBy]);

  // 3. Otwórz ofertę z parametru offer=id (w razie potrzeby doładuj pozostałe partycje)
  useEffect(() => {
    const targetId = initialOfferIdRef.current;
    if (!targetId || !summaryLoaded || loading || selectedOffer) return;

    const found = allOffers.find((o) => o.id === targetId);
    if (found) {
      setSelectedOffer(found);
      initialOfferIdRef.current = null;
      return;
    }

    if (deepLinkExpandedRef.current) {
      initialOfferIdRef.current = null;
      return;
    }
    deepLinkExpandedRef.current = true;

    const voivs = filters.voivodeship === 'all' ? ALL_VOIVODESHIPS : [filters.voivodeship];
    const cats: CategoryKey[] = ['houses', 'plots', 'habitats'];
    const remaining: Array<{ cat: CategoryKey; v: Voivodeship; key: string }> = [];
    for (const cat of cats) {
      for (const v of voivs) {
        const key = `${cat}-${v}`;
        if (!loadedKeysRef.current.has(key)) {
          remaining.push({ cat, v, key });
        }
      }
    }

    if (remaining.length === 0) {
      initialOfferIdRef.current = null;
      return;
    }

    let cancelled = false;
    (async () => {
      const lastUpdated = summary?.lastUpdated ?? null;
      const results = await runWithConcurrency(remaining, FETCH_CONCURRENCY, async ({ cat, v, key }) => {
        const { items, ok } = await loadSinglePartition(cat, v, lastUpdated);
        return { key, items, ok };
      });
      if (cancelled) return;
      const succeeded = results.filter((r) => r.ok);
      if (succeeded.length > 0) {
        setPartitionCache((prev) => {
          const next = new Map(prev);
          for (const { key, items } of succeeded) {
            next.set(key, items);
            loadedKeysRef.current.add(key);
          }
          return next;
        });
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [allOffers, selectedOffer, summaryLoaded, loading, summary?.lastUpdated, filters.voivodeship]);

  // 4. Synchronizacja filtrów, sortowania, widoku i wybranej oferty z URL (query string)
  useEffect(() => {
    const isTabChange = filters.tab !== previousTabRef.current;
    previousTabRef.current = filters.tab;

    const timeout = setTimeout(() => {
      syncUrlWithFilters(filters, selectedOffer?.id || null, isTabChange);
    }, 150);

    return () => clearTimeout(timeout);
  }, [filters, selectedOffer]);

  // 5. Obsługa nawigacji przyciskami Wstecz / Dalej w przeglądarce (popstate)
  useEffect(() => {
    const handlePopState = () => {
      const { filters: nextFilters, selectedOfferId: nextOfferId } = parseUrlFilters();
      setFilters(nextFilters);
      previousTabRef.current = nextFilters.tab;

      if (nextOfferId) {
        const found = allOffers.find((o) => o.id === nextOfferId);
        if (found) setSelectedOffer(found);
      } else {
        setSelectedOffer(null);
      }
    };

    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, [allOffers]);

  return {
    offers: sortedOffers,
    totalCount: allOffers.length,
    filteredCount: sortedOffers.length,
    summary,
    loading,
    error,
    filters,
    setFilters,
    selectedOffer,
    setSelectedOffer,
  };
}
