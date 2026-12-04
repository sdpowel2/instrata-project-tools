// "New in price list": products in the latest price list that aren't in the
// catalog, one row per brand. Admins pick the brands to add (all of a brand's
// new items, or the ones ticked in Preview), the catalog manufacturer they go
// under, and whether later lists keep adding that brand's new items. Brands
// left alone simply show again with the next list's items.

import { Fragment, useCallback, useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, Loader2, Plus } from 'lucide-react';
import {
  addBrandProducts, fetchBrandQueue, fetchCatalogManufacturers, fetchListRows, setBrand,
  type BrandQueueRow, type PriceListRow, type VendorConnection, type VendorPriceList,
} from '../../lib/vendorConnections';
import { Badge } from './vendorUi';
import { money, td, th } from './vendorFormat';

export function BrandQueue({ connection, list, onChanged }: {
  connection: VendorConnection; list: VendorPriceList; onChanged: () => void;
}) {
  const [brands, setBrands] = useState<BrandQueueRow[] | null>(null);
  const [manufacturers, setManufacturers] = useState<{ manufacturer: string; products: number }[]>([]);
  const [mfrInput, setMfrInput] = useState<Record<string, string>>({});
  const [onlyNew, setOnlyNew] = useState(true);
  const [search, setSearch] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<{ brandKey: string; rowNos: number[] | null; count: number } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);

  const load = useCallback(() => {
    fetchBrandQueue(list.id).then(setBrands).catch((e) => setNote({ tone: 'err', text: e.message }));
  }, [list.id]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => { fetchCatalogManufacturers().then(setManufacturers).catch(() => {}); }, []);

  const known = useMemo(() => new Set(manufacturers.map((m) => m.manufacturer)), [manufacturers]);
  const mfrFor = (b: BrandQueueRow) => mfrInput[b.brand_key] ?? b.manufacturer ?? '';

  const shown = useMemo(() => {
    const term = search.trim().toLowerCase();
    return (brands ?? []).filter((b) => (!onlyNew || b.new_count > 0) && (!term || b.brand.toLowerCase().includes(term)
      || (b.manufacturer ?? '').toLowerCase().includes(term)));
  }, [brands, onlyNew, search]);

  const saveBrand = async (b: BrandQueueRow, keepUpdated: boolean) => {
    setBusy(b.brand_key);
    try {
      const mfr = mfrFor(b).trim() || null;
      if (keepUpdated && !mfr) throw new Error(`Choose the catalog manufacturer for ${b.brand} first.`);
      await setBrand(connection.id, b.brand_key, b.brand, mfr, keepUpdated);
      load();
    } catch (e) {
      setNote({ tone: 'err', text: (e as Error).message });
    } finally {
      setBusy(null);
    }
  };

  const add = async (brandKey: string, rowNos: number[] | null) => {
    const b = brands?.find((x) => x.brand_key === brandKey);
    if (!b) return;
    setConfirm(null);
    setBusy(brandKey);
    setNote(null);
    try {
      const r = await addBrandProducts(list.id, brandKey, mfrFor(b).trim(), rowNos, b.keep_updated);
      setNote({ tone: 'ok', text: `Added ${r.added.toLocaleString()} ${b.brand} product${r.added === 1 ? '' : 's'} under ${mfrFor(b).trim()}.`
        + (r.skipped ? ` ${r.skipped} skipped (already in the catalog or removed earlier).` : '') + ' Undo under Catalog changes.' });
      setOpen(null);
      load();
      onChanged();
    } catch (e) {
      setNote({ tone: 'err', text: (e as Error).message });
    } finally {
      setBusy(null);
    }
  };

  if (!brands) return <Loader2 size={16} className="animate-spin text-navy" />;
  const totalNew = brands.reduce((s, b) => s + b.new_count, 0);

  return (
    <div className="space-y-3">
      <p className="text-xs text-text-secondary max-w-4xl">
        {totalNew.toLocaleString()} items in the {list.price_date} list aren't in the catalog, across{' '}
        {brands.filter((b) => b.new_count > 0).length} brands. Add a brand to bring its items in under the catalog manufacturer you
        choose, priced from this list (sell price at that manufacturer's usual markup, or a 30% margin for a manufacturer new to the
        catalog, never below MAP). Tick <span className="font-semibold">Keep up to date</span> to add that brand's new items
        automatically when later lists are applied. Brands you leave here show again with the next list.
      </p>

      <div className="flex items-center gap-3 flex-wrap">
        <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search brands" className="input text-xs py-1 w-56" />
        <label className="text-xs flex items-center gap-1.5">
          <input type="checkbox" checked={onlyNew} onChange={() => setOnlyNew((v) => !v)} /> Only brands with new items
        </label>
        {note && (
          <span className={`text-xs ${note.tone === 'ok' ? 'text-green-700' : 'text-red-700'}`}>{note.text}</span>
        )}
      </div>

      {confirm && (
        <div className="rounded-lg border border-amber-300 bg-amber-50 p-3 flex items-center justify-between gap-3 flex-wrap">
          <p className="text-sm text-amber-900">
            Add {confirm.count.toLocaleString()} {brands.find((b) => b.brand_key === confirm.brandKey)?.brand} product
            {confirm.count === 1 ? '' : 's'} to the catalog under “{mfrFor(brands.find((b) => b.brand_key === confirm.brandKey)!).trim()}”?
          </p>
          <div className="flex items-center gap-2">
            <button onClick={() => setConfirm(null)} className="btn-secondary text-sm">Cancel</button>
            <button onClick={() => add(confirm.brandKey, confirm.rowNos)} className="btn-primary text-sm">Add to catalog</button>
          </div>
        </div>
      )}

      <datalist id={`mfrs-${connection.id}`}>
        {manufacturers.map((m) => <option key={m.manufacturer} value={m.manufacturer}>{m.products.toLocaleString()} products</option>)}
      </datalist>

      <div className="overflow-x-auto bg-white border border-border rounded-lg">
        <table className="w-full text-xs">
          <thead className="bg-gray-50"><tr>
            <th className={th} /><th className={th}>Brand</th><th className={`${th} text-right`}>New</th>
            <th className={`${th} text-right`}>In catalog</th><th className={th}>New items by category</th>
            <th className={th}>Catalog manufacturer</th><th className={th}>Keep up to date</th><th className={th} />
          </tr></thead>
          <tbody>
            {shown.map((b) => {
              const mfr = mfrFor(b).trim();
              const cats = Object.entries(b.categories).sort((x, y) => y[1] - x[1]);
              return (
                <Fragment key={b.brand_key}>
                  <tr className="border-t border-border align-top">
                    <td className={td}>
                      {b.new_count > 0 && (
                        <button onClick={() => setOpen(open === b.brand_key ? null : b.brand_key)} className="text-text-secondary hover:text-navy" title="Preview">
                          {open === b.brand_key ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                        </button>
                      )}
                    </td>
                    <td className={`${td} font-medium text-text-primary`}>{b.brand}</td>
                    <td className={`${td} text-right font-semibold`}>{b.new_count.toLocaleString()}</td>
                    <td className={`${td} text-right`}>{b.in_catalog.toLocaleString()}</td>
                    <td className={`${td} text-text-secondary max-w-[260px]`}>
                      {cats.slice(0, 3).map(([k, v]) => `${k} ${v}`).join(' · ')}{cats.length > 3 ? ` · +${cats.length - 3} more` : ''}
                    </td>
                    <td className={td}>
                      <input
                        list={`mfrs-${connection.id}`}
                        value={mfrFor(b)}
                        onChange={(e) => setMfrInput((m) => ({ ...m, [b.brand_key]: e.target.value }))}
                        onBlur={() => { if (mfrInput[b.brand_key] !== undefined && mfr !== (b.manufacturer ?? '')) saveBrand(b, b.keep_updated); }}
                        placeholder={b.brand}
                        className="input text-xs py-1 w-48"
                      />
                      <div className="mt-0.5">
                        {mfr && !known.has(mfr) && <Badge tone="amber">New manufacturer</Badge>}
                        {mfr && known.has(mfr) && b.source === 'learned' && mfrInput[b.brand_key] === undefined && (
                          <span className="text-[10px] text-text-secondary">Suggested from matched SKUs</span>
                        )}
                      </div>
                    </td>
                    <td className={td}>
                      <input type="checkbox" checked={b.keep_updated} disabled={busy === b.brand_key}
                        onChange={() => saveBrand(b, !b.keep_updated)} />
                    </td>
                    <td className={`${td} text-right whitespace-nowrap`}>
                      {busy === b.brand_key ? <Loader2 size={12} className="animate-spin inline" /> : b.new_count > 0 && (
                        <button
                          disabled={!mfr}
                          title={mfr ? undefined : 'Choose the catalog manufacturer first'}
                          onClick={() => setConfirm({ brandKey: b.brand_key, rowNos: null, count: b.new_count })}
                          className="btn-primary text-xs py-1 inline-flex items-center gap-1 disabled:opacity-50"
                        >
                          <Plus size={12} /> Add {b.new_count.toLocaleString()}
                        </button>
                      )}
                    </td>
                  </tr>
                  {open === b.brand_key && (
                    <tr className="border-t border-border bg-gray-50/60">
                      <td colSpan={8} className="p-3">
                        <BrandPreview list={list} brand={b} disabled={!mfr}
                          onAdd={(rowNos) => setConfirm({ brandKey: b.brand_key, rowNos, count: rowNos.length })} />
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
      {shown.length === 0 && <p className="text-sm text-text-secondary">No brands to show.</p>}
    </div>
  );
}

function BrandPreview({ list, brand, disabled, onAdd }: {
  list: VendorPriceList; brand: BrandQueueRow; disabled: boolean; onAdd: (rowNos: number[]) => void;
}) {
  const [rows, setRows] = useState<PriceListRow[] | null>(null);
  const [excluded, setExcluded] = useState<Set<number>>(new Set());
  const [cats, setCats] = useState<Set<string> | null>(null);   // null = all categories
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    fetchListRows(list.id, { brandKey: brand.brand_key, match: 'new' }).then(setRows).catch((e) => setError(e.message));
  }, [list.id, brand.brand_key]);

  const catOf = (r: PriceListRow) => r.main_category ?? 'Uncategorized';
  const visible = (rows ?? []).filter((r) => !cats || cats.has(catOf(r)));
  const chosen = visible.filter((r) => !excluded.has(r.row_no));
  const allCats = [...new Set((rows ?? []).map(catOf))].sort();

  if (error) return <p className="text-xs text-red-700">{error}</p>;
  if (!rows) return <Loader2 size={16} className="animate-spin text-navy" />;
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2 flex-wrap">
        <span className="text-xs text-text-secondary">Categories:</span>
        {allCats.map((cat) => {
          const on = !cats || cats.has(cat);
          return (
            <button key={cat}
              onClick={() => setCats((cur) => {
                const next = new Set(cur ?? allCats);
                if (next.has(cat)) next.delete(cat); else next.add(cat);
                return next.size === allCats.length ? null : next;
              })}
              className={`text-[11px] rounded-full px-2 py-0.5 border ${on ? 'bg-navy text-white border-navy' : 'bg-white border-border text-text-secondary'}`}>
              {cat} ({rows.filter((r) => catOf(r) === cat).length})
            </button>
          );
        })}
        <button disabled={disabled || chosen.length === 0} onClick={() => onAdd(chosen.map((r) => r.row_no))}
          className="btn-primary text-xs py-1 ml-auto disabled:opacity-50" title={disabled ? 'Choose the catalog manufacturer first' : undefined}>
          Add selected ({chosen.length.toLocaleString()})
        </button>
      </div>
      <div className="overflow-x-auto bg-white border border-border rounded-lg max-h-[420px]">
        <table className="w-full text-xs">
          <thead className="bg-gray-50 sticky top-0"><tr>
            <th className={th}>
              <input type="checkbox" checked={chosen.length === visible.length && visible.length > 0}
                onChange={() => setExcluded(chosen.length === visible.length ? new Set(visible.map((r) => r.row_no)) : new Set())} />
            </th>
            <th className={th}>Model</th><th className={th}>Description</th><th className={th}>Category</th>
            <th className={`${th} text-right`}>Dealer</th><th className={`${th} text-right`}>MAP</th><th className={`${th} text-right`}>List</th>
          </tr></thead>
          <tbody>
            {visible.map((r) => (
              <tr key={r.row_no} className="border-t border-border">
                <td className={td}>
                  <input type="checkbox" checked={!excluded.has(r.row_no)}
                    onChange={() => setExcluded((s) => { const n = new Set(s); if (n.has(r.row_no)) n.delete(r.row_no); else n.add(r.row_no); return n; })} />
                </td>
                <td className={`${td} font-mono`}>{r.model ?? r.vendor_part ?? r.sku}</td>
                <td className={`${td} max-w-[360px] truncate`} title={r.description ?? ''}>{r.short_description ?? r.name ?? r.description}</td>
                <td className={td}>{catOf(r)}{r.product_category ? ` · ${r.product_category}` : ''}</td>
                <td className={`${td} text-right`}>{money(r.dealer)}</td>
                <td className={`${td} text-right`}>{money(r.map_price || null)}</td>
                <td className={`${td} text-right`}>{money(r.list_price || null)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {rows.length >= 2000 && <p className="text-xs text-text-secondary">Showing the first 2,000 items.</p>}
    </div>
  );
}
