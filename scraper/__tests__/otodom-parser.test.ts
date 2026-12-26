import { describe, expect, it } from 'vitest';
import { parseOtodomHtml } from '../src/sources/otodom.js';

function wrapNextData(payload: unknown): string {
  return `<html><head></head><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(
    payload
  )}</script></body></html>`;
}

describe('parseOtodomHtml', () => {
  it('odrzuca ghost ID (>=10 cyfr) oraz rekordy z datą sprzed 2010 roku', () => {
    const html = wrapNextData({
      props: {
        pageProps: {
          data: {
            searchAds: {
              pagination: { totalPages: 1, totalItems: 3, currentPage: 1 },
              items: [
                {
                  id: 9000062224,
                  title: 'Recycled slot',
                  slug: 'recycled-slot-ID1',
                  totalPrice: { value: 199000, currency: 'PLN' },
                  areaInSquareMeters: 100,
                  dateCreated: '2026-10-01T10:00:00Z',
                  location: { address: { province: { name: 'lubelskie' }, city: { name: 'Lublin' } } },
                },
                {
                  id: 96713039500067,
                  title: 'Duplicate 14 digit',
                  slug: 'dup-14-ID2',
                  totalPrice: { value: 250000, currency: 'PLN' },
                  areaInSquareMeters: 100,
                  dateCreated: '1999-03-01T00:00:01Z',
                  location: { address: { province: { name: 'lubelskie' }, city: { name: 'Lublin' } } },
                },
                {
                  id: 68111222,
                  title: 'Real house',
                  slug: 'real-house-ID3',
                  totalPrice: { value: 500000, currency: 'PLN' },
                  areaInSquareMeters: 100,
                  dateCreated: '2026-10-01T10:00:00Z',
                  location: { address: { province: { name: 'lubelskie' }, city: { name: 'Lublin' } } },
                },
              ],
            },
          },
        },
      },
    });

    const result = parseOtodomHtml(html, 'lubelskie', 'house');
    expect(result.items).toHaveLength(1);
    expect(result.items[0].id).toBe('otodom-68111222');
  });

  it('odrzuca oferty z sąsiedniego województwa', () => {
    const html = wrapNextData({
      props: {
        pageProps: {
          data: {
            searchAds: {
              items: [
                {
                  id: 68222333,
                  title: 'Dom w Śląskim',
                  slug: 'dom-slaskie-ID4',
                  totalPrice: { value: 600000, currency: 'PLN' },
                  areaInSquareMeters: 120,
                  dateCreated: '2026-10-01T10:00:00Z',
                  location: {
                    address: {
                      province: { name: 'śląskie' },
                      city: { name: 'Katowice' },
                    },
                  },
                },
                {
                  id: 68222334,
                  title: 'Dom w Małopolskim',
                  slug: 'dom-malopolskie-ID5',
                  totalPrice: { value: 700000, currency: 'PLN' },
                  areaInSquareMeters: 140,
                  dateCreated: '2026-10-01T10:00:00Z',
                  location: {
                    address: {
                      province: { name: 'małopolskie' },
                      city: { name: 'Kraków' },
                    },
                  },
                },
              ],
            },
          },
        },
      },
    });

    const result = parseOtodomHtml(html, 'malopolskie', 'house');
    expect(result.items).toHaveLength(1);
    expect(result.items[0].id).toBe('otodom-68222334');
  });

  it('deduplikuje oferty po sourceUrl preferując wpis ze zdjęciem oraz kanonikalizuje powiat', () => {
    const html = wrapNextData({
      props: {
        pageProps: {
          data: {
            searchAds: {
              items: [
                {
                  id: 68333001,
                  title: 'Dom bez zdjęcia',
                  slug: 'ten-sam-slug-ID6',
                  totalPrice: { value: 400000, currency: 'PLN' },
                  areaInSquareMeters: 100,
                  dateCreated: '2026-10-01T10:00:00Z',
                  location: {
                    address: { province: { name: 'lubelskie' }, city: { name: 'Chełm' } },
                    reverseGeocoding: {
                      locations: [{ id: 'lubelskie/chelmski', name: 'chelmski', locationLevel: 'county', fullName: 'powiat chelmski' }],
                    },
                  },
                },
                {
                  id: 68333002,
                  title: 'Dom ze zdjęciem',
                  slug: 'ten-sam-slug-ID6',
                  totalPrice: { value: 400000, currency: 'PLN' },
                  areaInSquareMeters: 100,
                  dateCreated: '2026-10-01T10:00:00Z',
                  images: [{ medium: 'https://img.example.com/1.jpg' }],
                  location: {
                    address: { province: { name: 'lubelskie' }, city: { name: 'Chełm' } },
                    reverseGeocoding: {
                      locations: [{ id: 'lubelskie/chelmski', name: 'chelmski', locationLevel: 'county', fullName: 'powiat chelmski' }],
                    },
                  },
                },
              ],
            },
          },
        },
      },
    });

    const result = parseOtodomHtml(html, 'lubelskie', 'house');
    expect(result.items).toHaveLength(1);
    expect(result.items[0].id).toBe('otodom-68333002');
    expect(result.items[0].imageUrl).toBe('https://img.example.com/1.jpg');
    expect(result.items[0].county).toBe('chełmski');
  });
});
