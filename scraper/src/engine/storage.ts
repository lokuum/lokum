import fs from 'node:fs/promises';
import path from 'node:path';
import type { PropertyOffer, PropertyType, SummaryStats, Voivodeship } from 'shared';
import { DATA_OUTPUT_DIR, SUPPORTED_TYPES, SUPPORTED_VOIVODESHIPS } from '../config.js';

export function getPartitionFilename(voivodeship: Voivodeship, type: PropertyType): string {
  const category = type === 'house' ? 'houses' : type === 'plot' ? 'plots' : 'habitats';
  return `${category}-${voivodeship}.json`;
}

async function ensureDir(dirPath: string): Promise<void> {
  await fs.mkdir(dirPath, { recursive: true });
}

export async function loadPartition(voivodeship: Voivodeship, type: PropertyType): Promise<PropertyOffer[]> {
  const filename = getPartitionFilename(voivodeship, type);
  const filePath = path.join(DATA_OUTPUT_DIR, filename);

  try {
    const content = await fs.readFile(filePath, 'utf-8');
    const data = JSON.parse(content);
    if (Array.isArray(data)) {
      return data;
    }
    console.error(`[Storage] Partition ${filename} does not contain a JSON array`);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== 'ENOENT') {
      console.error(`[Storage] Failed to load/parse partition ${filename}:`, err);
    }
  }

  return [];
}

export async function savePartition(
  voivodeship: Voivodeship,
  type: PropertyType,
  offers: PropertyOffer[]
): Promise<void> {
  const filename = getPartitionFilename(voivodeship, type);
  const jsonContent = JSON.stringify(offers);

  await ensureDir(DATA_OUTPUT_DIR);
  await fs.writeFile(path.join(DATA_OUTPUT_DIR, filename), jsonContent, 'utf-8');
}

function computeTrimmedMean(values: number[], trimFraction = 0.02): number {
  const positive = values.filter((v) => Number.isFinite(v) && v > 0).sort((a, b) => a - b);
  if (positive.length === 0) return 0;
  const trimCount = positive.length >= 20 ? Math.floor(positive.length * trimFraction) : 0;
  const slice = trimCount > 0 ? positive.slice(trimCount, positive.length - trimCount) : positive;
  if (slice.length === 0) return 0;
  return Math.round(slice.reduce((acc, v) => acc + v, 0) / slice.length);
}

function computeMedian(values: number[]): number {
  const positive = values.filter((v) => Number.isFinite(v) && v > 0).sort((a, b) => a - b);
  if (positive.length === 0) return 0;
  const mid = Math.floor(positive.length / 2);
  if (positive.length % 2 === 0) {
    return Math.round((positive[mid - 1] + positive[mid]) / 2);
  }
  return Math.round(positive[mid]);
}

function isReliablePriceDrop(o: PropertyOffer): boolean {
  if (o.currentPrice < 5000) return false;
  if (o.initialPrice > 50_000_000) return false;
  if (!(o.priceChangePercent < 0 && o.priceChangePercent > -80)) return false;
  if (!(o.areaM2 > 0)) return false;
  const expectedPpm2 = o.currentPrice / o.areaM2;
  if (expectedPpm2 <= 0) return false;
  if (Math.abs(o.currentPricePerM2 - expectedPpm2) / expectedPpm2 > 0.15) return false;
  if (o.source === 'otodom' && o.sourceId.length >= 10) return false;
  return true;
}

export async function generateAndSaveSummary(allOffers: PropertyOffer[]): Promise<SummaryStats> {
  // Deduplikuj aktywne oferty po id
  const uniqueActive = new Map<string, PropertyOffer>();
  for (const o of allOffers) {
    if (o.status === 'removed') continue;
    if (!uniqueActive.has(o.id)) {
      uniqueActive.set(o.id, o);
    }
  }
  const activeOffers = Array.from(uniqueActive.values());

  const houses = activeOffers.filter((o) => o.propertyType === 'house');
  const plots = activeOffers.filter((o) => o.propertyType === 'plot');
  const habitats = activeOffers.filter((o) => o.propertyType === 'habitat');

  const priceDrops = activeOffers.filter((o) => o.priceChangeAmount < 0);

  const housePpm2 = houses.map((h) => h.currentPricePerM2 || 0);
  const plotPpm2 = plots.map((p) => p.currentPricePerM2 || 0);
  const habitatPpm2 = habitats.map((h) => h.currentPricePerM2 || 0);

  // Największe wiarygodne obniżki (posortowane po % spadku)
  const topPriceDrops = priceDrops
    .filter(isReliablePriceDrop)
    .sort((a, b) => a.priceChangePercent - b.priceChangePercent)
    .slice(0, 50);

  const summary: SummaryStats = {
    totalHouses: houses.length,
    totalPlots: plots.length,
    totalHabitats: habitats.length,
    totalPriceDrops: priceDrops.length,
    avgHousePricePerM2: computeTrimmedMean(housePpm2),
    avgPlotPricePerM2: computeTrimmedMean(plotPpm2),
    avgHabitatPricePerM2: computeTrimmedMean(habitatPpm2),
    medianHousePricePerM2: computeMedian(housePpm2),
    medianPlotPricePerM2: computeMedian(plotPpm2),
    medianHabitatPricePerM2: computeMedian(habitatPpm2),
    lastUpdated: new Date().toISOString(),
    topPriceDrops,
  };

  const summaryContent = JSON.stringify(summary);

  await ensureDir(DATA_OUTPUT_DIR);
  await fs.writeFile(path.join(DATA_OUTPUT_DIR, 'summary.json'), summaryContent, 'utf-8');

  return summary;
}

export async function generateSummaryFromAllPartitions(): Promise<SummaryStats> {
  const allOffers: PropertyOffer[] = [];
  const voivodeships: Voivodeship[] = [...SUPPORTED_VOIVODESHIPS];
  const types: PropertyType[] = [...SUPPORTED_TYPES];

  for (const v of voivodeships) {
    for (const t of types) {
      const part = await loadPartition(v, t);
      allOffers.push(...part);
    }
  }

  return generateAndSaveSummary(allOffers);
}
