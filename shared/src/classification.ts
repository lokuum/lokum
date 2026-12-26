import type { PropertyType } from './types.js';
import { normalizeText } from './geo.js';

const HABITAT_KEYWORDS = ['siedlisk', 'zagrodow', 'gospodarstw', 'lesniczowk'];

function containsHabitatKeyword(normalizedText: string): boolean {
  return HABITAT_KEYWORDS.some((kw) => normalizedText.includes(kw));
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripCityTokens(normalizedText: string, normalizedCity: string): string {
  if (!normalizedCity) return normalizedText;
  const escaped = escapeRegExp(normalizedCity);
  const hyphenated = escapeRegExp(normalizedCity.replace(/\s+/g, '-'));
  return normalizedText
    .replace(new RegExp(`\\b${escaped}\\b`, 'g'), ' ')
    .replace(new RegExp(`\\b${hyphenated}\\b`, 'g'), ' ');
}

/**
 * Rozpoznaje, czy dana oferta (dom lub działka) to w rzeczywistości siedlisko / gospodarstwo.
 */
export function isHabitatOffer(offer: {
  title?: string;
  sourceUrl?: string;
  street?: string;
  description?: string;
  city?: string;
}): boolean {
  const normCity = offer.city ? normalizeText(offer.city) : '';
  const cityContainsKeyword = normCity ? containsHabitatKeyword(normCity) : false;

  const titleText = stripCityTokens(normalizeText(offer.title || ''), normCity);
  const descText = normalizeText(offer.description || '');

  // Nie sprawdzamy offer.street (ul. Zagrodowa / ul. Leśniczówka nie oznacza siedliska).
  // Jeśli sama nazwa miejscowości zawiera słowo kluczowe (np. wieś Siedliska / Leśniczówka),
  // pomijamy też sourceUrl, ponieważ slug URL zawsze zawiera nazwę miejscowości.
  const urlText = cityContainsKeyword ? '' : stripCityTokens(normalizeText(offer.sourceUrl || ''), normCity);

  const combined = `${titleText} ${urlText} ${descText}`;
  return containsHabitatKeyword(combined);
}

/**
 * Klasyfikuje typ nieruchomości: 'habitat' (jeśli spełnia kryteria siedliska) lub bazowy typ ('house' / 'plot').
 */
export function classifyPropertyType(
  baseType: 'house' | 'plot',
  offer: {
    title?: string;
    sourceUrl?: string;
    street?: string;
    description?: string;
    city?: string;
  }
): PropertyType {
  if (isHabitatOffer(offer)) {
    return 'habitat';
  }
  return baseType;
}
