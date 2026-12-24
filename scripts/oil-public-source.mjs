import {oilDate} from '../src/oil-data.js';
import {fetchSourceBytes} from './source-fetch.mjs';

export const EIA_INVENTORY_CSV = 'https://ir.eia.gov/wpsr/psw00.csv';
export const FRED_OIL_IDS = {wti: 'DCOILWTICO', brent: 'DCOILBRENTEU'};
const FRED = 'https://fred.stlouisfed.org';
const DAY = 86400000;
const PRICE = /^-?\d+(?:\.\d+)?$/;

function releaseDates(release_date, next_release_date) {
  if (next_release_date) return {release_date, next_release_date};
  return {
    release_date,
    next_release_date: new Date(Date.parse(release_date) + 7 * DAY).toISOString().slice(0, 10),
    next_release_estimated: true,
  };
}

export function parseEiaInventoryCsv(csv) {
  const [header, ...lines] = csv.trimEnd().split(/\r?\n/);
  if (header !== 'Release_Date,Date,Region,Sourcekey,Value,Suppression_Flag') throw Error('EIA inventory columns changed');
  const rows = [];
  let releaseDate;
  for (const line of lines) {
    const cells = line.split(',');
    if (cells.length !== 6) throw Error('EIA inventory columns changed');
    const [published, date, region, id, rawValue, suppressed] = cells;
    if (id !== 'WCESTUS1') continue;
    if (region !== 'U.S.' || !oilDate(published) || !oilDate(date) || date > published || suppressed ||
        (releaseDate && releaseDate !== published) || (rows.length && date <= rows.at(-1).date) ||
        !/^\d+(?:\.0+)?$/.test(rawValue)) throw Error('Invalid EIA inventory record');
    const value = Number(rawValue);
    if (!Number.isSafeInteger(value) || value <= 0 || value > 100000000) throw Error('Invalid EIA inventory value');
    releaseDate = published;
    rows.push({date, value});
  }
  if (rows.length < 60) throw Error('EIA inventory history unexpectedly short');
  return {...releaseDates(releaseDate), rows: rows.slice(-260)};
}

export function parseFredOil(csv, html, id, now) {
  const [header, ...lines] = csv.trimEnd().split(/\r?\n/);
  if (header !== 'observation_date,' + id) throw Error('FRED oil series ID changed');
  const rows = [];
  let last = '';
  for (const line of lines) {
    const cells = line.split(',');
    const [date, rawValue] = cells;
    if (cells.length !== 2 || !oilDate(date) || date <= last) throw Error('Invalid FRED observation date');
    last = date;
    if (rawValue === '' || rawValue === '.') continue;
    const value = Number(rawValue);
    if (!PRICE.test(rawValue) || !Number.isFinite(value) || Math.abs(value) > 100000) throw Error('Invalid FRED oil value');
    rows.push({date, value});
  }
  if (rows.length < 60) throw Error('FRED oil history unexpectedly short');

  const metadata = html.match(/<script\s+type="application\/ld\+json">([\s\S]*?)<\/script>/i);
  const dataset = metadata && JSON.parse(metadata[1]);
  if (dataset?.['@type'] !== 'Dataset' || dataset.alternateName !== id || dataset.distribution?.contentUrl !== FRED + '/series/' + id ||
      dataset.license !== FRED + '/legal/#copyright-public-domain' ||
      !html.includes('U.S. Energy Information Administration') ||
      !/<span class="series-meta-value-units">\s*Dollars per Barrel\s*<\/span>/.test(html)) throw Error('FRED oil series identity changed');

  const latest = html.match(/<span class="series-meta-value">(\d{4}-\d{2}-\d{2}):<\/span>\s*<span class="series-meta-observation-value">\s*(-?\d+(?:\.\d+)?)\s*<\/span>/);
  if (latest?.[1] !== rows.at(-1).date || Number(latest[2]) !== rows.at(-1).value) throw Error('FRED oil page and CSV disagree');

  const modified = dataset.dateModified;
  if (typeof modified !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}-0[56]:00$/.test(modified) ||
      !oilDate(modified.slice(0, 10)) || !Number.isFinite(Date.parse(modified)) || Date.parse(modified) > now + 300000) throw Error('Invalid FRED update date');

  const scheduled = html.match(/Next Release Date:\s*<span[^>]*>\s*([A-Z][a-z]{2} \d{1,2}, \d{4})\s*<\/span>/)?.[1];
  const next = scheduled ? new Date(scheduled + ' UTC') : null;
  if (next && next.getUTCDate() !== Number.parseInt(scheduled.slice(4), 10)) throw Error('Invalid FRED next release date');
  const nextReleaseDate = next?.toISOString().slice(0, 10);
  return {...releaseDates(modified.slice(0, 10), nextReleaseDate), rows: rows.slice(-780)};
}

export async function fetchPublicOil(key, {fetcher, sleep, now}) {
  async function read(url, accept) {
    const {buffer} = await fetchSourceBytes(url, {accept, maxBytes: 500000, fetcher, sleep});
    return new TextDecoder('utf-8', {fatal: true}).decode(buffer);
  }
  if (key === 'inventory') {
    return {...parseEiaInventoryCsv(await read(EIA_INVENTORY_CSV, 'text/plain')), collection_source_url: EIA_INVENTORY_CSV};
  }
  const id = FRED_OIL_IDS[key];
  const url = FRED + '/graph/fredgraph.csv?id=' + id;
  const [csv, metadata] = await Promise.all([read(url, 'application/csv'), read(FRED + '/series/' + id, 'text/html')]);
  return {...parseFredOil(csv, metadata, id, now), collection_source_url: url};
}
