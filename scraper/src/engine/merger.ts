import type { PropertyOffer, PropertyStatus } from 'shared';
import { canonicalizeCounty, isWithinVoivodeship } from 'shared';

export interface MergeStats {
  newOffersCount: number;
  priceDropsCount: number;
  priceIncreasesCount: number;
  unchangedCount: number;
  removedCount: number;
  totalActive: number;
}

function resolveStatus(priceChangeAmount: number): PropertyStatus {
  if (priceChangeAmount < 0) return 'price_drop';
  if (priceChangeAmount > 0) return 'price_increase';
  return 'active';
}

export function mergeOffers(
  existingOffers: PropertyOffer[],
  freshOffers: PropertyOffer[],
  daysUntilRemoved = 7
): { merged: PropertyOffer[]; stats: MergeStats } {
  const existingMap = new Map<string, PropertyOffer>();
  for (const offer of existingOffers) {
    existingMap.set(offer.id, { ...offer });
  }

  const now = new Date();
  const nowIso = now.toISOString();
  const todayStr = nowIso.split('T')[0];

  const stats: MergeStats = {
    newOffersCount: 0,
    priceDropsCount: 0,
    priceIncreasesCount: 0,
    unchangedCount: 0,
    removedCount: 0,
    totalActive: 0,
  };

  const freshIds = new Set<string>();

  for (const fresh of freshOffers) {
    freshIds.add(fresh.id);
    const existing = existingMap.get(fresh.id);

    if (!existing) {
      // Nowa oferta
      const firstSeenDate = (fresh.firstSeenAt || nowIso).split('T')[0];
      const initialHistory: typeof fresh.priceHistory =
        fresh.priceHistory && fresh.priceHistory.length > 0
          ? [...fresh.priceHistory]
          : [
              {
                date: firstSeenDate,
                price: fresh.currentPrice,
                pricePerM2: fresh.currentPricePerM2,
              },
            ];

      const newOffer: PropertyOffer = {
        ...fresh,
        county: canonicalizeCounty(fresh.county),
        status: 'active',
        firstSeenAt: fresh.firstSeenAt || nowIso,
        lastSeenAt: nowIso,
        initialPrice: fresh.currentPrice,
        priceChangeAmount: 0,
        priceChangePercent: 0,
        priceHistory: initialHistory,
      };
      existingMap.set(fresh.id, newOffer);
      stats.newOffersCount++;
    } else {
      // Istniejąca oferta
      existing.lastSeenAt = nowIso;
      if (existing.status === 'removed') {
        existing.removedAt = undefined;
      }

      // Aktualizacja zmiennych metadanych
      if (fresh.title) existing.title = fresh.title;
      if (fresh.sourceUrl) existing.sourceUrl = fresh.sourceUrl;
      if (fresh.city) existing.city = fresh.city;
      if (fresh.street !== undefined) existing.street = fresh.street;
      if (fresh.isDirectOwner !== undefined) existing.isDirectOwner = fresh.isDirectOwner;
      if (fresh.isNearBorder !== undefined) existing.isNearBorder = fresh.isNearBorder;
      if (fresh.imageUrl) existing.imageUrl = fresh.imageUrl;
      if (fresh.plotAreaM2 && fresh.plotAreaM2 > 0) existing.plotAreaM2 = fresh.plotAreaM2;

      const freshCounty = canonicalizeCounty(fresh.county);
      if (freshCounty) {
        existing.county = freshCounty;
      } else {
        existing.county = canonicalizeCounty(existing.county);
      }

      const areaChanged = Boolean(fresh.areaM2 && fresh.areaM2 > 0 && fresh.areaM2 !== existing.areaM2);
      if (fresh.areaM2 && fresh.areaM2 > 0) {
        existing.areaM2 = fresh.areaM2;
      }

      if (
        fresh.coordinates &&
        (!existing.coordinates || !isWithinVoivodeship(existing.voivodeship, existing.coordinates))
      ) {
        existing.coordinates = fresh.coordinates;
      }

      // Zapewnienie poprawności priceHistory w istniejącym rekordzie
      if (!Array.isArray(existing.priceHistory) || existing.priceHistory.length === 0) {
        const initDate = (existing.firstSeenAt || nowIso).split('T')[0];
        existing.priceHistory = [
          {
            date: initDate,
            price: existing.initialPrice || existing.currentPrice,
            pricePerM2: existing.currentPricePerM2,
          },
        ];
      }

      const priceChanged = fresh.currentPrice !== existing.currentPrice;

      if (priceChanged) {
        const oldPrice = existing.currentPrice;
        existing.previousPrice = oldPrice;
        existing.currentPrice = fresh.currentPrice;
        existing.currentPricePerM2 =
          existing.areaM2 > 0
            ? Math.round((fresh.currentPrice / existing.areaM2) * 100) / 100
            : fresh.currentPricePerM2;
        existing.priceChangeAmount = fresh.currentPrice - existing.initialPrice;
        existing.priceChangePercent =
          existing.initialPrice > 0
            ? Math.round(((fresh.currentPrice - existing.initialPrice) / existing.initialPrice) * 1000) / 10
            : 0;

        // Aktualizacja lub dopisanie wpisu do chronologicznej historii cen (data - cena)
        const lastHistory = existing.priceHistory[existing.priceHistory.length - 1];
        if (lastHistory && lastHistory.date === todayStr) {
          lastHistory.price = fresh.currentPrice;
          lastHistory.pricePerM2 = existing.currentPricePerM2;
        } else {
          existing.priceHistory.push({
            date: todayStr,
            price: fresh.currentPrice,
            pricePerM2: existing.currentPricePerM2,
          });
        }

        // Sortowanie chronologiczne po dacie rosnąco
        existing.priceHistory.sort((a, b) => a.date.localeCompare(b.date));

        if (fresh.currentPrice < oldPrice) {
          stats.priceDropsCount++;
        } else {
          stats.priceIncreasesCount++;
        }
      } else {
        if (areaChanged && existing.areaM2 > 0) {
          existing.currentPricePerM2 = Math.round((existing.currentPrice / existing.areaM2) * 100) / 100;
        }
        stats.unchangedCount++;
      }

      // Spójny status wyliczany zawsze względem initialPrice (reaktywacja nie gubi obniżki/podwyżki)
      existing.priceChangeAmount = existing.currentPrice - existing.initialPrice;
      existing.priceChangePercent =
        existing.initialPrice > 0
          ? Math.round((existing.priceChangeAmount / existing.initialPrice) * 1000) / 10
          : 0;
      existing.status = resolveStatus(existing.priceChangeAmount);
    }
  }

  // Wykrywanie ofert, które zniknęły
  const removalThresholdMs = daysUntilRemoved * 24 * 60 * 60 * 1000;

  for (const offer of existingMap.values()) {
    if (offer.status !== 'removed') {
      const lastSeen = new Date(offer.lastSeenAt).getTime();
      if (now.getTime() - lastSeen > removalThresholdMs && !freshIds.has(offer.id)) {
        offer.status = 'removed';
        offer.removedAt = nowIso;
        stats.removedCount++;
      } else {
        stats.totalActive++;
      }
    }
  }

  // Deterministyczne sortowanie po ID dla stabilnych diffów w Git
  const merged = Array.from(existingMap.values()).sort((a, b) => a.id.localeCompare(b.id));

  return { merged, stats };
}
