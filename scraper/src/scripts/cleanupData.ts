import type { PropertyOffer, PropertyStatus, PropertyType, Voivodeship } from 'shared';
import {
  canonicalizeCounty,
  getLocationCoordinates,
  inferCounty,
  isBorderLocation,
  isHabitatOffer,
  isWithinVoivodeship,
  normalizeText,
} from 'shared';
import { SUPPORTED_TYPES, SUPPORTED_VOIVODESHIPS } from '../config.js';
import { generateAndSaveSummary, loadPartition, savePartition } from '../engine/storage.js';

function roundCoord(val: number): number {
  return Math.round(val * 1e5) / 1e5;
}

function resolveStatus(priceChangeAmount: number): PropertyStatus {
  if (priceChangeAmount < 0) return 'price_drop';
  if (priceChangeAmount > 0) return 'price_increase';
  return 'active';
}

function inferBaseTypeFromHabitat(offer: PropertyOffer): 'house' | 'plot' {
  if (offer.plotAreaM2 && offer.plotAreaM2 > 0) return 'house';
  const normUrl = normalizeText(offer.sourceUrl || '');
  const normTitle = normalizeText(offer.title || '');
  if (normUrl.includes('/dzialk') || normTitle.startsWith('dzialka')) return 'plot';
  if (normUrl.includes('/dom-') || normTitle.startsWith('dom ')) return 'house';
  // Heurystyka dla pozostałych przypadków: małe metraże to z reguły domy
  return offer.areaM2 > 0 && offer.areaM2 < 400 ? 'house' : 'plot';
}

function offerScore(o: PropertyOffer): [number, number, number, number] {
  const validCoord = o.coordinates && isWithinVoivodeship(o.voivodeship, o.coordinates) ? 1 : 0;
  const hasImg = o.imageUrl ? 1 : 0;
  const histLen = Array.isArray(o.priceHistory) ? o.priceHistory.length : 0;
  const lastSeen = o.lastSeenAt ? new Date(o.lastSeenAt).getTime() || 0 : 0;
  return [validCoord, hasImg, histLen, lastSeen];
}

function isBetterOffer(candidate: PropertyOffer, existing: PropertyOffer): boolean {
  const a = offerScore(candidate);
  const b = offerScore(existing);
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return false;
}

async function main() {
  console.log('=== Rozpoczynam czyszczenie i naprawę danych w data/ ===');

  let rawCount = 0;
  let removedDropped = 0;
  let ghostsDropped = 0;
  let habitatsReclassified = 0;
  let countiesFixed = 0;
  let coordsFixed = 0;
  let ppm2Fixed = 0;
  let statusFixed = 0;
  let dedupedById = 0;
  let dedupedByUrl = 0;

  const byId = new Map<string, PropertyOffer>();
  const urlToId = new Map<string, string>();

  for (const v of SUPPORTED_VOIVODESHIPS) {
    for (const t of SUPPORTED_TYPES) {
      const part = await loadPartition(v, t);
      rawCount += part.length;

      for (const raw of part) {
        if (raw.status === 'removed') {
          removedDropped++;
          continue;
        }

        const isOtodomGhost =
          raw.source === 'otodom' &&
          (String(raw.sourceId || '').length >= 10 ||
            (raw.firstSeenAt && raw.firstSeenAt < '2010-01-01'));
        if (isOtodomGhost) {
          ghostsDropped++;
          continue;
        }

        const offer: PropertyOffer = { ...raw };

        // 1. Normalizacja powiatu (wraz z poprawką dla Dąbrowy Górniczej w woj. śląskim)
        const oldCounty = offer.county;
        let canonCounty = canonicalizeCounty(offer.county) || inferCounty(offer.city);
        if (
          offer.voivodeship === 'slaskie' &&
          normalizeText(offer.city || '').startsWith('dabrowa gornicza') &&
          (!canonCounty || canonCounty === 'dąbrowski')
        ) {
          canonCounty = 'dąbrowa górnicza';
        }
        if (canonCounty !== oldCounty) {
          offer.county = canonCounty;
          countiesFixed++;
        }

        // 2. Weryfikacja klasyfikacji siedliska
        if (
          offer.propertyType === 'habitat' &&
          !isHabitatOffer({
            title: offer.title,
            sourceUrl: offer.sourceUrl,
            city: offer.city,
          })
        ) {
          offer.propertyType = inferBaseTypeFromHabitat(offer);
          habitatsReclassified++;
        }

        // 3. Spójność finansów i statusu
        if (offer.areaM2 > 0 && offer.currentPrice > 0) {
          const expectedPpm2 = Math.round((offer.currentPrice / offer.areaM2) * 100) / 100;
          if (
            !offer.currentPricePerM2 ||
            Math.abs(offer.currentPricePerM2 - expectedPpm2) / expectedPpm2 > 0.05
          ) {
            offer.currentPricePerM2 = expectedPpm2;
            ppm2Fixed++;
          }
        }

        const initial = offer.initialPrice > 0 ? offer.initialPrice : offer.currentPrice;
        offer.initialPrice = initial;
        offer.priceChangeAmount = offer.currentPrice - initial;
        offer.priceChangePercent =
          initial > 0 ? Math.round((offer.priceChangeAmount / initial) * 1000) / 10 : 0;
        const expectedStatus = resolveStatus(offer.priceChangeAmount);
        if (offer.status !== expectedStatus) {
          offer.status = expectedStatus;
          statusFixed++;
        }
        delete offer.removedAt;

        // 4. Strefa przygraniczna
        offer.isNearBorder = isBorderLocation(offer.voivodeship, offer.county, offer.city);

        // 5. Współrzędne: weryfikacja bounding boxu + zaokrąglenie do 5 miejsc
        if (!offer.coordinates || !isWithinVoivodeship(offer.voivodeship, offer.coordinates)) {
          offer.coordinates = getLocationCoordinates(
            offer.voivodeship,
            offer.city,
            offer.county,
            undefined,
            offer.street
          );
          coordsFixed++;
        } else {
          offer.coordinates = {
            lat: roundCoord(offer.coordinates.lat),
            lng: roundCoord(offer.coordinates.lng),
          };
        }

        // 6. Globalna deduplikacja po id i sourceUrl
        const existingById = byId.get(offer.id);
        if (existingById) {
          dedupedById++;
          if (isBetterOffer(offer, existingById)) {
            byId.set(offer.id, offer);
            if (offer.sourceUrl) urlToId.set(offer.sourceUrl, offer.id);
          }
          continue;
        }

        const existingUrlId = offer.sourceUrl ? urlToId.get(offer.sourceUrl) : undefined;
        if (existingUrlId) {
          const existingByUrl = byId.get(existingUrlId);
          dedupedByUrl++;
          if (existingByUrl && isBetterOffer(offer, existingByUrl)) {
            byId.delete(existingUrlId);
            byId.set(offer.id, offer);
            urlToId.set(offer.sourceUrl, offer.id);
          }
          continue;
        }

        byId.set(offer.id, offer);
        if (offer.sourceUrl) urlToId.set(offer.sourceUrl, offer.id);
      }
    }
  }

  // Grupowanie i zapis partycji posortowanych deterministycznie po id
  const buckets = new Map<string, PropertyOffer[]>();
  for (const v of SUPPORTED_VOIVODESHIPS) {
    for (const t of SUPPORTED_TYPES) {
      buckets.set(`${v}:${t}`, []);
    }
  }

  const allClean = Array.from(byId.values());
  for (const offer of allClean) {
    const key = `${offer.voivodeship}:${offer.propertyType}`;
    const list = buckets.get(key);
    if (list) {
      list.push(offer);
    }
  }

  for (const v of SUPPORTED_VOIVODESHIPS as Voivodeship[]) {
    for (const t of SUPPORTED_TYPES as PropertyType[]) {
      const list = buckets.get(`${v}:${t}`) || [];
      list.sort((a, b) => a.id.localeCompare(b.id));
      await savePartition(v, t, list);
    }
  }

  const summary = await generateAndSaveSummary(allClean);

  console.log('\n=== Wyniki czyszczenia ===');
  console.log(`  Wiersze wejściowe:        ${rawCount}`);
  console.log(`  Usunięte (removed):       ${removedDropped}`);
  console.log(`  Duchy Otodom:             ${ghostsDropped}`);
  console.log(`  Duplikaty po ID:          ${dedupedById}`);
  console.log(`  Duplikaty po sourceUrl:   ${dedupedByUrl}`);
  console.log(`  Reklasyfikowane siedliska:${habitatsReclassified}`);
  console.log(`  Naprawione powiaty:       ${countiesFixed}`);
  console.log(`  Naprawione współrzędne:   ${coordsFixed}`);
  console.log(`  Naprawione ceny/m²:       ${ppm2Fixed}`);
  console.log(`  Naprawione statusy:       ${statusFixed}`);
  console.log(`  Pozostałe aktywne oferty: ${allClean.length}`);
  console.log('\n=== Nowe summary.json ===');
  console.log(`  Domy:      ${summary.totalHouses} (śr. ucinana: ${summary.avgHousePricePerM2} zł/m², mediana: ${summary.medianHousePricePerM2} zł/m²)`);
  console.log(`  Działki:   ${summary.totalPlots} (śr. ucinana: ${summary.avgPlotPricePerM2} zł/m², mediana: ${summary.medianPlotPricePerM2} zł/m²)`);
  console.log(`  Siedliska: ${summary.totalHabitats} (śr. ucinana: ${summary.avgHabitatPricePerM2} zł/m², mediana: ${summary.medianHabitatPricePerM2} zł/m²)`);
  console.log(`  Obniżki:   ${summary.totalPriceDrops} (topPriceDrops: ${summary.topPriceDrops.length})`);
}

main().catch((err) => {
  console.error('[CLEANUP ERROR]', err);
  process.exit(1);
});
