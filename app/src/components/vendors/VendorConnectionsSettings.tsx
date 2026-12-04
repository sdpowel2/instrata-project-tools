// Settings → Vendor Connections (admin only): per connection, the update
// interval, environment, apply mode and guardrails. next_run_at is recomputed
// by a database trigger whenever the schedule changes.

import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Loader2 } from 'lucide-react';
import {
  describeSchedule, fetchConnections, fetchPriceListUploaders, saveConnectionSettings, savePriceListUploaders,
  FREQUENCY_LABELS, WEEKDAYS,
  type ConnectionSettings, type VendorConnection, type VendorFrequency,
} from '../../lib/vendorConnections';

const FREQUENCIES = Object.keys(FREQUENCY_LABELS) as VendorFrequency[];
const TIMES = Array.from({ length: 48 }, (_, i) => {
  const h = Math.floor(i / 2);
  const m = i % 2 ? 30 : 0;
  const label = `${((h + 11) % 12) + 1}:${m ? '30' : '00'} ${h < 12 ? 'AM' : 'PM'}`;
  return { value: `${String(h).padStart(2, '0')}:${m ? '30' : '00'}:00`, label };
});

const pick = (c: VendorConnection): ConnectionSettings => ({
  enabled: c.enabled, environment: c.environment, frequency: c.frequency, run_time: c.run_time,
  run_weekday: c.run_weekday, run_monthday: c.run_monthday, apply_mode: c.apply_mode,
  change_threshold_pct: c.change_threshold_pct, capture_promo: c.capture_promo, recompute_sell_price: c.recompute_sell_price,
  expected_every_days: c.expected_every_days,
});

export function VendorConnectionsSettings() {
  const [connections, setConnections] = useState<VendorConnection[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    fetchConnections().then(setConnections).catch((e) => setError(e.message));
  }, []);

  // Deep link from the Products tab: /settings#vendor-connections
  useEffect(() => {
    if (connections && window.location.hash === '#vendor-connections') {
      ref.current?.closest('[id="vendor-connections"]')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }, [connections]);

  if (error) return <p className="text-sm text-red-700">Couldn't load vendor connections: {error}</p>;
  if (!connections) return <div className="py-6 flex justify-center"><Loader2 size={18} className="animate-spin text-text-secondary" /></div>;
  if (connections.length === 0) return <p className="text-sm text-text-secondary">No vendor connections set up.</p>;

  return (
    <div ref={ref} className="space-y-6">
      {connections.map((c) => {
        const onSaved = (next: VendorConnection) => setConnections((list) => list?.map((x) => (x.id === next.id ? next : x)) ?? null);
        return c.kind === 'file'
          ? <PriceListSettingsForm key={c.id} connection={c} onSaved={onSaved} />
          : <ConnectionSettingsForm key={c.id} connection={c} onSaved={onSaved} />;
      })}
      {connections.some((c) => c.kind === 'file') && <PriceListUploadersForm />}
    </div>
  );
}

function ConnectionSettingsForm({ connection: c, onSaved }: { connection: VendorConnection; onSaved: (c: VendorConnection) => void }) {
  const [form, setForm] = useState<ConnectionSettings>(pick(c));
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Inline confirmation (not window.confirm, which some embedded browsers suppress).
  const [confirmProd, setConfirmProd] = useState(false);

  const set = <K extends keyof ConnectionSettings>(k: K, v: ConnectionSettings[K]) => {
    setConfirmProd(false);
    setForm((f) => ({ ...f, [k]: v }));
  };
  const dirty = JSON.stringify(form) !== JSON.stringify(pick(c));
  const switchingToProd = form.environment === 'production' && c.environment === 'sandbox';

  const save = async (confirmed = false) => {
    if (switchingToProd && !confirmed) { setConfirmProd(true); return; }
    setConfirmProd(false);
    setSaving(true);
    setError(null);
    try {
      onSaved(await saveConnectionSettings(c.id, form));
      setSaved(true);
      setTimeout(() => setSaved(false), 2000);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const scheduled = form.enabled && form.frequency !== 'manual';
  const label = 'text-sm font-medium text-text-primary';
  const hint = 'text-xs text-text-secondary mt-0.5 block';

  return (
    <div className="border border-border rounded-lg p-4">
      <div className="flex items-center justify-between gap-3 flex-wrap mb-4">
        <div>
          <div className="text-sm font-semibold text-navy">{c.display_name}</div>
          <div className="text-xs text-text-secondary">
            Maintains {c.vendor_name} pricing · {describeSchedule(c)}
            {c.enabled && c.next_run_at && <> · next run {new Date(c.next_run_at).toLocaleString()}</>}
          </div>
        </div>
        <label className="flex items-center gap-2 text-sm font-medium">
          <input type="checkbox" checked={form.enabled} onChange={(e) => set('enabled', e.target.checked)} />
          Scheduled updates on
        </label>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <label className="block">
          <span className={label}>Update interval</span>
          <select className="input mt-1.5" value={form.frequency} onChange={(e) => set('frequency', e.target.value as VendorFrequency)}>
            {FREQUENCIES.map((f) => <option key={f} value={f}>{FREQUENCY_LABELS[f]}</option>)}
          </select>
          <span className={hint}>
            {form.frequency === 'every_6h' || form.frequency === 'every_12h'
              ? 'Counted from the start time below.' : 'A full refresh takes about an hour of background work.'}
          </span>
        </label>

        <label className="block">
          <span className={label}>{form.frequency === 'every_6h' || form.frequency === 'every_12h' ? 'Starting at' : 'Run time'} (Eastern)</span>
          <select className="input mt-1.5" value={form.run_time.slice(0, 8)} disabled={form.frequency === 'manual'}
            onChange={(e) => set('run_time', e.target.value)}>
            {TIMES.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
          </select>
        </label>

        {form.frequency === 'weekly' && (
          <label className="block">
            <span className={label}>Day of week</span>
            <select className="input mt-1.5" value={form.run_weekday} onChange={(e) => set('run_weekday', Number(e.target.value))}>
              {WEEKDAYS.map((d, i) => <option key={d} value={i}>{d}</option>)}
            </select>
          </label>
        )}
        {form.frequency === 'monthly' && (
          <label className="block">
            <span className={label}>Day of month</span>
            <select className="input mt-1.5" value={form.run_monthday} onChange={(e) => set('run_monthday', Number(e.target.value))}>
              {Array.from({ length: 28 }, (_, i) => i + 1).map((d) => <option key={d} value={d}>{d}</option>)}
            </select>
          </label>
        )}

        <label className="block">
          <span className={label}>API environment</span>
          <select className="input mt-1.5" value={form.environment} onChange={(e) => set('environment', e.target.value as ConnectionSettings['environment'])}>
            <option value="sandbox">Sandbox (test data — never changes the catalog)</option>
            <option value="production">Production (live account)</option>
          </select>
        </label>

        <label className="block">
          <span className={label}>When prices change</span>
          <select className="input mt-1.5" value={form.apply_mode} onChange={(e) => set('apply_mode', e.target.value as ConnectionSettings['apply_mode'])}>
            <option value="auto">Update the catalog (hold big changes for approval)</option>
            <option value="dry_run">Dry run — log what would change, update nothing</option>
          </select>
          <span className={hint}>Applies to scheduled runs. Products → Vendor Connections always offers both.</span>
        </label>

        <label className="block">
          <span className={label}>Hold changes bigger than (±%)</span>
          <input type="number" min={1} max={500} className="input mt-1.5" value={form.change_threshold_pct}
            onChange={(e) => set('change_threshold_pct', Number(e.target.value))} />
          <span className={hint}>Bigger dealer-cost moves wait on the Products page for approval.</span>
        </label>

        <div className="space-y-2 pt-1">
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" className="mt-0.5" checked={form.recompute_sell_price} onChange={(e) => set('recompute_sell_price', e.target.checked)} />
            <span>
              <span className="font-medium text-text-primary">Move the sell price with cost</span>
              <span className={hint}>Keeps each product's current price-to-cost ratio.</span>
            </span>
          </label>
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" className="mt-0.5" checked={form.capture_promo} onChange={(e) => set('capture_promo', e.target.checked)} />
            <span>
              <span className="font-medium text-text-primary">Capture promo pricing</span>
              <span className={hint}>One extra API call per 100 products.</span>
            </span>
          </label>
        </div>
      </div>

      {!scheduled && form.enabled && (
        <p className="text-xs text-amber-700 mt-3">Interval is Manual only — nothing will run on a schedule.</p>
      )}

      {confirmProd && (
        <div className="mt-4 rounded-md border border-amber-300 bg-amber-50 p-3 flex items-center justify-between gap-3 flex-wrap">
          <p className="text-sm text-amber-900">
            Switch {c.display_name} to the production API? Runs will use your live account
            {form.apply_mode === 'auto' ? ' and update catalog prices.' : '. Dry run is on, so catalog prices won\'t change.'}
          </p>
          <div className="flex items-center gap-2">
            <button onClick={() => setConfirmProd(false)} className="btn-secondary">Cancel</button>
            <button onClick={() => save(true)} className="btn-primary">Switch to production</button>
          </div>
        </div>
      )}

      <div className="flex items-center justify-between gap-3 mt-5 pt-4 border-t border-border">
        <Link to="/products" className="text-xs text-navy hover:underline">Run history, approvals and SKU matching are on Products → Vendor Connections</Link>
        <div className="flex items-center gap-3">
          {error && <span className="text-sm text-red-700">{error}</span>}
          {saved && <span className="text-sm text-green-600">Saved</span>}
          <button onClick={() => save()} disabled={saving || !dirty || confirmProd} className="btn-primary disabled:opacity-50">
            {saving ? <><Loader2 size={14} className="animate-spin inline mr-1" />Saving…</> : 'Save Changes'}
          </button>
        </div>
      </div>
    </div>
  );
}

// ── Price-list connections (Midwich): no schedule or API settings ──────────

function PriceListSettingsForm({ connection: c, onSaved }: { connection: VendorConnection; onSaved: (c: VendorConnection) => void }) {
  const [threshold, setThreshold] = useState(c.change_threshold_pct);
  const [recompute, setRecompute] = useState(c.recompute_sell_price);
  const [everyDays, setEveryDays] = useState<number | ''>(c.expected_every_days ?? '');
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dirty = threshold !== c.change_threshold_pct || recompute !== c.recompute_sell_price || (everyDays || null) !== c.expected_every_days;
  const label = 'text-sm font-medium text-text-primary';
  const hint = 'text-xs text-text-secondary mt-0.5 block';

  const saveForm = async () => {
    setSaving(true);
    setError(null);
    try {
      onSaved(await saveConnectionSettings(c.id, {
        change_threshold_pct: threshold, recompute_sell_price: recompute, expected_every_days: everyDays || null,
      }));
      setSaved(true);
      setTimeout(() => setSaved(false), 2000);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="border border-border rounded-lg p-4">
      <div className="mb-4">
        <div className="text-sm font-semibold text-navy">{c.display_name}</div>
        <div className="text-xs text-text-secondary">Maintains {c.vendor_name} pricing from uploaded price lists (no API, no schedule).</div>
      </div>
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <label className="block">
          <span className={label}>Hold changes bigger than (±%)</span>
          <input type="number" min={1} max={500} className="input mt-1.5" value={threshold} onChange={(e) => setThreshold(Number(e.target.value))} />
          <span className={hint}>Bigger dealer-cost moves wait on the Products page for approval.</span>
        </label>
        <label className="block">
          <span className={label}>Expect a new price list every (days)</span>
          <input type="number" min={1} max={366} className="input mt-1.5" value={everyDays}
            onChange={(e) => setEveryDays(e.target.value === '' ? '' : Number(e.target.value))} />
          <span className={hint}>The Products page shows Overdue after this many days.</span>
        </label>
        <label className="flex items-start gap-2 text-sm pt-6">
          <input type="checkbox" className="mt-0.5" checked={recompute} onChange={(e) => setRecompute(e.target.checked)} />
          <span>
            <span className="font-medium text-text-primary">Move the sell price with cost</span>
            <span className={hint}>Keeps each product's current price-to-cost ratio.</span>
          </span>
        </label>
      </div>
      <div className="flex items-center justify-end gap-3 mt-5 pt-4 border-t border-border">
        {error && <span className="text-sm text-red-700">{error}</span>}
        {saved && <span className="text-sm text-green-600">Saved</span>}
        <button onClick={saveForm} disabled={saving || !dirty} className="btn-primary disabled:opacity-50">
          {saving ? <><Loader2 size={14} className="animate-spin inline mr-1" />Saving…</> : 'Save Changes'}
        </button>
      </div>
    </div>
  );
}

function PriceListUploadersForm() {
  const [value, setValue] = useState<string | null>(null);
  const [initial, setInitial] = useState('');
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    fetchPriceListUploaders().then((v) => { setValue(v); setInitial(v); }).catch((e) => setError(e.message));
  }, []);

  const saveForm = async () => {
    if (value === null) return;
    setSaving(true);
    setError(null);
    try {
      const clean = value.split(',').map((x) => x.trim()).filter(Boolean).join(', ');
      await savePriceListUploaders(clean);
      setValue(clean);
      setInitial(clean);
      setSaved(true);
      setTimeout(() => setSaved(false), 2000);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="border border-border rounded-lg p-4">
      <label className="block">
        <span className="text-sm font-medium text-text-primary">People who can upload price lists</span>
        <input className="input mt-1.5" value={value ?? ''} disabled={value === null} onChange={(e) => setValue(e.target.value)}
          placeholder="Emails, comma-separated" />
        <span className="text-xs text-text-secondary mt-0.5 block">
          They can upload a price list, run the dry run and apply it on Products → Vendor Connections. Approving held
          changes, adding brands to the catalog, matching SKUs and removing products stay with admins. Admins can always upload.
        </span>
      </label>
      <div className="flex items-center justify-end gap-3 mt-3">
        {error && <span className="text-sm text-red-700">{error}</span>}
        {saved && <span className="text-sm text-green-600">Saved</span>}
        <button onClick={saveForm} disabled={saving || value === null || value === initial} className="btn-primary disabled:opacity-50">
          {saving ? <><Loader2 size={14} className="animate-spin inline mr-1" />Saving…</> : 'Save'}
        </button>
      </div>
    </div>
  );
}
