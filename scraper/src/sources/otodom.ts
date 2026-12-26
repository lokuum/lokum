import type { PropertyOffer, PropertyType, Voivodeship } from 'shared';
import {
  canonicalizeCounty,
  classifyPropertyType,
  getLocationCoordinates,
  inferCounty,
  isBorderLocation,
  isWithinVoivodeship,
  normalizeVoivodeship,
} from 'shared';
import { OTODOM_VOIVODESHIP_SLUGS } from '../config.js';
import { fetchWithRetry } from '../utils/http.js';

interface OtodomSearchResponse {
  props: {
    pageProps: {
      data?: {
        searchAds?: {
          pagination?: {
            totalPages?: number;
            totalItems?: number;
            currentPage?: number;
          };
          items?: Array<{
            id: number;
            title: string;
            slug: string;
            totalPrice?: { value: number; currency: string };
            pricePerSquareMeter?: { value: number; currency: string };
            areaInSquareMeters?: number;
            terrainAreaInSquareMeters?: number;
            isPrivateOwner?: boolean;
            images?: Array<{ medium?: string; large?: string }>;
            dateCreated?: string;
            dateModified?: string;
            location?: {
              address?: {
                city?: { name?: string };
                street?: { name?: string };
                province?: { name?: string };
              };
              reverseGeocoding?: {
                locations?: Array<{
                  id: string;
                  name: string;
                  locationLevel: string;
                  fullName: string;
                }>;
              };
              coordinates?: {
                latitude?: number;
                longitude?: number;
              };
            };
          }>;
        };
      };
    };
  };
}

export interface FetchResult {
  items: PropertyOffer[];
  totalPages: number;
  totalItems: number;
}

function roundCoord(val: number): number {
  return Math.round(val * 1e5) / 1e5;
}

export function parseOtodomHtml(
  html: string,
  voivodeship: Voivodeship,
  type: PropertyType,
  page = 1
): FetchResult {
  const match = html.match(/<script id="__NEXT_DATA__" type="application\/json"[^>]*>(.*?)<\/script>/s);

  if (!match) {
    console.warn(`[Otodom] No __NEXT_DATA__ found for ${voivodeship} (${type}), page ${page}`);
    return { items: [], totalPages: 0, totalItems: 0 };
  }

  let data: OtodomSearchResponse;
  try {
    data = JSON.parse(match[1]);
  } catch (err) {
    console.error(`[Otodom] JSON parse error for ${voivodeship} (${type}) page ${page}:`, err);
    return { items: [], totalPages: 0, totalItems: 0 };
  }

  const searchAds = data.props?.pageProps?.data?.searchAds;
  const pagination = searchAds?.pagination;
  const rawItems = searchAds?.items || [];

  const now = new Date().toISOString();

  const dedupByUrl = new Map<string, PropertyOffer>();
  const seenIds = new Set<string>();

  for (const item of rawItems) {
    if (!item.totalPrice?.value || item.totalPrice.value <= 0) continue;

    const sourceId = String(item.id);
    // Odrzuć promowane slot-ID (90000622xx) i zduplikowane 14-cyfrowe ID (9<id>00067)
    if (sourceId.length >= 10) continue;

    // Odrzuć ghost rekordy z fałszywą datą typu 1999-03-01 / 1999-02-28
    if (item.dateCreated) {
      const parsedCreated = new Date(item.dateCreated);
      if (!Number.isNaN(parsedCreated.getTime()) && parsedCreated.getUTCFullYear() < 2010) {
        continue;
      }
    }

    const revLocations = item.location?.reverseGeocoding?.locations || [];
    const provinceName =
      item.location?.address?.province?.name ||
      revLocations.find((l) => l.locationLevel === 'province')?.name;

    // Odrzuć wycieki ofert z sąsiednich województw
    if (provinceName) {
      const resolvedVoivodeship = normalizeVoivodeship(provinceName);
      if (resolvedVoivodeship && resolvedVoivodeship !== voivodeship) {
        continue;
      }
    }

    const id = `otodom-${sourceId}`;
    const sourceUrl = `https://www.otodom.pl/pl/oferta/${item.slug}`;

    // Ekstrakcja powiatu, gminy i miasta z reverseGeocoding
    const countyObj = revLocations.find((l) => l.locationLevel === 'county');
    const communeObj = revLocations.find((l) => l.locationLevel === 'commune');
    const cityObj = revLocations.find((l) => l.locationLevel === 'city_or_village' || l.locationLevel === 'city');

    const rawCity = cityObj ? cityObj.name : item.location?.address?.city?.name || 'Nieznana miejscowość';
    let county = countyObj ? countyObj.name : undefined;
    const commune = communeObj ? communeObj.name : undefined;

    if (!county) {
      county = inferCounty(rawCity) || (commune ? inferCounty(commune) : undefined);
    }
    if (!county) {
      for (const loc of revLocations) {
        const parts = loc.id.split('/');
        if (parts.length >= 2 && parts[1]) {
          county = inferCounty(parts[1]) || parts[1];
          break;
        }
      }
    }
    county = canonicalizeCounty(county);

    const city = rawCity;
    const street = item.location?.address?.street?.name || undefined;

    const areaM2 = item.areaInSquareMeters || 0;
    const currentPrice = item.totalPrice.value;
    const computedPpm2 = areaM2 > 0 ? Math.round((currentPrice / areaM2) * 100) / 100 : 0;
    const apiPpm2 = item.pricePerSquareMeter?.value;
    const currentPricePerM2 =
      apiPpm2 && computedPpm2 > 0 && Math.abs(apiPpm2 - computedPpm2) / computedPpm2 <= 0.05
        ? apiPpm2
        : computedPpm2 || apiPpm2 || 0;

    // Zweryfikuj współrzędne z API względem granic województwa
    let coordinates: { lat: number; lng: number };
    const apiLat = item.location?.coordinates?.latitude;
    const apiLng = item.location?.coordinates?.longitude;
    if (
      typeof apiLat === 'number' &&
      typeof apiLng === 'number' &&
      isWithinVoivodeship(voivodeship, { lat: apiLat, lng: apiLng })
    ) {
      coordinates = { lat: roundCoord(apiLat), lng: roundCoord(apiLng) };
    } else {
      coordinates = getLocationCoordinates(voivodeship, city, county, commune, street);
    }

    const isNearBorder = isBorderLocation(voivodeship, county, city);
    const imageUrl = item.images?.[0]?.medium || item.images?.[0]?.large;
    const dateCreated = item.dateCreated ? new Date(item.dateCreated).toISOString() : now;

    const resolvedType = classifyPropertyType(type === 'habitat' ? 'plot' : type, {
      title: item.title,
      sourceUrl,
      street,
      city,
    });

    const offer: PropertyOffer = {
      id,
      source: 'otodom',
      sourceId,
      sourceUrl,
      propertyType: resolvedType,
      title: item.title,
      voivodeship,
      county,
      city,
      street,
      coordinates,
      isNearBorder,
      areaM2,
      plotAreaM2:
        (resolvedType === 'house' || resolvedType === 'habitat') && item.terrainAreaInSquareMeters
          ? item.terrainAreaInSquareMeters
          : undefined,
      currentPrice,
      currentPricePerM2,
      initialPrice: currentPrice,
      priceChangeAmount: 0,
      priceChangePercent: 0,
      priceHistory: [
        {
          date: dateCreated.split('T')[0],
          price: currentPrice,
          pricePerM2: currentPricePerM2,
        },
      ],
      status: 'active',
      firstSeenAt: dateCreated,
      lastSeenAt: now,
      imageUrl,
      isDirectOwner: Boolean(item.isPrivateOwner),
    };

    const existingByUrl = dedupByUrl.get(sourceUrl);
    if (existingByUrl) {
      // Preferuj wpis ze zdjęciem
      if (!existingByUrl.imageUrl && offer.imageUrl) {
        seenIds.delete(existingByUrl.id);
        dedupByUrl.set(sourceUrl, offer);
        seenIds.add(offer.id);
      }
      continue;
    }

    if (seenIds.has(offer.id)) continue;
    seenIds.add(offer.id);
    dedupByUrl.set(sourceUrl, offer);
  }

  const items = Array.from(dedupByUrl.values());

  return {
    items,
    totalPages: pagination?.totalPages || (items.length > 0 ? page : 0),
    totalItems: pagination?.totalItems || items.length,
  };
}

export async function fetchOtodomPage(
  voivodeship: Voivodeship,
  type: PropertyType,
  page = 1
): Promise<FetchResult> {
  const category = type === 'house' ? 'dom' : 'dzialka';
  const voivodeshipSlug = OTODOM_VOIVODESHIP_SLUGS[voivodeship] || voivodeship;
  const url = `https://www.otodom.pl/pl/wyniki/sprzedaz/${category}/${voivodeshipSlug}?limit=36&page=${page}`;

  const html = await fetchWithRetry(url);
  return parseOtodomHtml(html, voivodeship, type, page);
}
