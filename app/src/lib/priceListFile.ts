// Read a vendor price-list workbook (Midwich "Instrata Tech Pricing") into rows
// for vendor_price_list_add_rows. Headers are matched by name, never by
// position: if a required column is missing the upload stops with a message.

import * as XLSX from 'xlsx';
import type { PriceListRowInput } from './vendorConnections';

type Field = keyof Omit<PriceListRowInput, 'row_no'>;

/** Column header (case/space-insensitive) → row field. */
const HEADERS: Record<string, Field> = {
  'brand': 'brand',
  'item code/sku': 'sku',
  'item code': 'sku',
  'sku': 'sku',
  'model': 'model',
  'name': 'name',
  'vendor part': 'vendor_part',
  'product category': 'product_category',
  'main category': 'main_category',
  'description': 'description',
  'short description': 'short_description',
  'list price': 'list_price',
  'map': 'map_price',
  'dealer': 'dealer',
  'qty avail': 'qty',
  'unit width': 'unit_width',
  'unit height': 'unit_height',
  'unit length': 'unit_length',
  'unit weight': 'unit_weight',
  'upc code': 'upc',
  'image location': 'image_url',
  'date added': 'date_added',
  'date discontinued': 'date_discontinued',
};

const REQUIRED: Field[] = ['brand', 'sku', 'model', 'dealer'];
const NUMBER_FIELDS = new Set<Field>(['list_price', 'map_price', 'dealer', 'unit_width', 'unit_height', 'unit_length', 'unit_weight']);
const DATE_FIELDS = new Set<Field>(['date_added', 'date_discontinued']);

const norm = (h: unknown) => String(h ?? '').trim().toLowerCase().replace(/\s+/g, ' ');

function toNumber(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : parseFloat(String(v).replace(/[$,\s]/g, ''));
  return Number.isFinite(n) ? n : null;
}

function toDate(v: unknown): string | null {
  if (v === null || v === undefined || v === '') return null;
  if (v instanceof Date && !Number.isNaN(v.getTime())) {
    return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`;
  }
  const s = String(v).trim();
  const us = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
  if (us) {
    const y = us[3].length === 2 ? `20${us[3]}` : us[3];
    return `${y}-${us[1].padStart(2, '0')}-${us[2].padStart(2, '0')}`;
  }
  return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : null;
}

function toText(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  return s === '' ? null : s;
}

export interface ParsedPriceList {
  sheetName: string;
  rows: PriceListRowInput[];
  brands: number;
  withPrice: number;
  unknownHeaders: string[];
}

/** Throws with a readable message when the sheet isn't a price list we recognise. */
export async function parsePriceListFile(file: File): Promise<ParsedPriceList> {
  const wb = XLSX.read(await file.arrayBuffer(), { type: 'array', cellDates: true });
  const sheetName = wb.SheetNames[0];
  if (!sheetName) throw new Error('The workbook has no sheets.');
  const grid = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[sheetName], { header: 1, raw: true, defval: null });

  // Header row: the first row that names at least the required columns.
  const headerIdx = grid.findIndex((r) => {
    const names = new Set((r ?? []).map(norm));
    return REQUIRED.every((f) => Object.entries(HEADERS).some(([h, field]) => field === f && names.has(h)));
  });
  if (headerIdx < 0) {
    const first = (grid[0] ?? []).map((h) => String(h ?? '')).filter(Boolean).slice(0, 12).join(', ');
    throw new Error(`Couldn't find the price list columns (need Brand, Item Code/SKU, Model and Dealer). First row: ${first || 'empty'}`);
  }
  const header = grid[headerIdx].map(norm);
  const colOf = new Map<Field, number>();
  const unknownHeaders: string[] = [];
  header.forEach((h, i) => {
    const field = HEADERS[h];
    if (field && !colOf.has(field)) colOf.set(field, i);
    else if (h && !field) unknownHeaders.push(String(grid[headerIdx][i]));
  });

  const rows: PriceListRowInput[] = [];
  const brands = new Set<string>();
  let withPrice = 0;
  for (let i = headerIdx + 1; i < grid.length; i++) {
    const r = grid[i] ?? [];
    if (r.every((v) => v === null || v === '')) continue;
    const get = (f: Field) => { const c = colOf.get(f); return c === undefined ? null : r[c]; };
    const row = { row_no: rows.length + 1 } as PriceListRowInput;
    for (const f of Object.values(HEADERS)) {
      if (f in row) continue;
      const v = get(f);
      (row as unknown as Record<string, unknown>)[f] = NUMBER_FIELDS.has(f) ? toNumber(v)
        : DATE_FIELDS.has(f) ? toDate(v)
        : f === 'qty' ? (toNumber(v) === null ? null : Math.round(toNumber(v)!))
        : toText(v);
    }
    if (!row.sku && !row.model) continue;
    if (row.brand) brands.add(row.brand.toLowerCase());
    if ((row.dealer ?? 0) > 0) withPrice++;
    rows.push(row);
  }
  if (rows.length === 0) throw new Error('The price list has no product rows.');
  return { sheetName, rows, brands: brands.size, withPrice, unknownHeaders };
}
