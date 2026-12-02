// One-line test of pushing a price change back into a D-Tools SI project.
// Answers the open questions in Product Spec/dtools-price-pushback-feasibility.md.
//
// Uses POST /SI/Publish/Projects/Update with UpdateProjectItemFieldIds so only
// cost (13) and/or price (14) are touched. Everything is read-only unless you
// pass --send on the `push` step, and `push` only ever targets ONE SIItemId.
//
// Setup (PowerShell, key copied to clipboard):
//   $env:DTOOLS_API_KEY = Get-Clipboard
//
// Steps:
//   1. node scripts/test-dtools-price-push.mts lines  --project <number> [--model <model>]
//   2. node scripts/test-dtools-price-push.mts push   --project <number> --si-item-id <id> --cost <n> [--price <n>]          (dry run: prints payload)
//      node scripts/test-dtools-price-push.mts push   --project <number> --si-item-id <id> --cost <n> [--price <n>] --send   (sends it)
//   3. node scripts/test-dtools-price-push.mts status --message <messageId>
//   4. node scripts/test-dtools-price-push.mts verify --project <number> --si-item-id <id>
//
// Review notes (write text into one line-item custom field, nothing else):
//      node scripts/test-dtools-price-push.mts note --project <number> --si-item-id <id> --field <N> --text "..." [--send]
//      node scripts/test-dtools-price-push.mts note --project <number> --si-item-id <id> --field <N> --clear [--send]
//
// To undo, run `push` again with the original cost/price printed in step 2.

const BASE = 'https://api.d-tools.com/SI';
const FIELD_UNIT_COST = 13;
const FIELD_UNIT_PRICE = 14;
const STATUS: Record<number, string> = { 1: 'Pending', 2: 'Imported (applied in SI)', 3: 'Failed' };

// ── args ────────────────────────────────────────────────────────────────────
const [cmd, ...rest] = process.argv.slice(2);
const args: Record<string, string | true> = {};
for (let i = 0; i < rest.length; i++) {
  const a = rest[i];
  if (!a.startsWith('--')) continue;
  const next = rest[i + 1];
  if (next === undefined || next.startsWith('--')) args[a.slice(2)] = true;
  else { args[a.slice(2)] = next; i++; }
}
const str = (k: string): string | undefined => (typeof args[k] === 'string' ? (args[k] as string) : undefined);
function need(k: string): string {
  const v = str(k);
  if (!v) die(`Missing --${k}`);
  return v!;
}
function num(k: string): number | undefined {
  const v = str(k);
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) die(`--${k} must be a non-negative number, got "${v}"`);
  return n;
}
function die(msg: string): never {
  console.error(`\n✖ ${msg}\n`);
  process.exit(1);
}

const apiKey = process.env.DTOOLS_API_KEY?.trim();
if (!apiKey) die('Set DTOOLS_API_KEY first:  $env:DTOOLS_API_KEY = Get-Clipboard');

// ── http ────────────────────────────────────────────────────────────────────
async function call(method: 'GET' | 'POST', path: string, body?: unknown): Promise<any> {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      'X-DTSI-ApiKey': apiKey!,
      Accept: 'application/json',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: any = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* non-JSON */ }
  if (!res.ok) die(`${method} ${path} → HTTP ${res.status}\n${text.slice(0, 1500)}`);
  return json ?? text;
}

// ── d-tools helpers ─────────────────────────────────────────────────────────
interface Line {
  SIItemId?: string;
  ComponentId?: string;
  TypeId?: number;
  Manufacturer?: string;
  Model?: string;
  LocationId?: string;
  Quantity?: number;
  PriceType?: string;
  UnitCost?: number;
  UnitPriceWithoutDiscount?: number;
  UnitPrice?: number;
  Discount?: number;
  OrderStatus?: string;
  UpdatedOn?: string;
}

const projNumberOf = (p: any) => String(p?.Number ?? p?.ProjectNumber ?? p?.number ?? '').trim();
const asList = (data: any): any[] =>
  Array.isArray(data) ? data : (data?.Projects ?? data?.projects ?? data?.Items ?? data?.items ?? []);

async function findProject(projectNumber: string): Promise<{ Id: string; Number: string; Name: string; Progress?: string }> {
  // --id <SI project GUID> skips the search entirely.
  const id = str('id');
  if (id) return { Id: id, Number: projectNumber, Name: '(looked up by --id)' };

  const want = projectNumber.trim().toLowerCase();
  const q = encodeURIComponent(projectNumber.trim());
  // First the exact query dtools-project-lookup uses in production, then wider ones.
  const attempts = [
    `/Subscribe/Projects?projectNumber=${q}&pageSize=5&pageNumber=1`,
    `/Subscribe/Projects?projectNumber=${q}&includeImported=true&includeArchived=true&pageSize=5&pageNumber=1`,
    `/Subscribe/Projects?searchText=${q}&includeImported=true&includeArchived=true&pageSize=25&pageNumber=1`,
  ];
  const seen: string[] = [];
  for (const path of attempts) {
    const data = await call('GET', path);
    const list = asList(data);
    const match = list.find((p) => projNumberOf(p).toLowerCase() === want);
    if (match) return { ...match, Number: projNumberOf(match) };
    seen.push(
      `  ${path}\n    → ${list.length} result(s)` +
      (list.length ? `: ${list.slice(0, 10).map((p) => `"${projNumberOf(p)}"`).join(', ')}` : '') +
      (!Array.isArray(data) && data && typeof data === 'object' ? `\n    response keys: ${Object.keys(data).join(', ')}` : ''),
    );
  }

  // Nothing matched: show what the key CAN see so we can tell a key problem from a search problem.
  const sample = asList(await call('GET', '/Subscribe/Projects?includeImported=true&pageSize=10&pageNumber=1'));
  die(
    `No D-Tools project with number "${projectNumber}".\n\nSearches tried:\n${seen.join('\n')}\n\n` +
    `This API key can see ${sample.length ? `projects like: ${sample.map((p) => `"${projNumberOf(p)}"`).join(', ')}` : 'NO projects at all'}.\n` +
    `If those aren't Instrata projects (or the list is empty), the key belongs to a different SI integration than the sync uses —\n` +
    `projects are only visible to the integration they were exported to. Use the same key as the Supabase DTOOLS_API_KEY secret,\n` +
    `or pass --id <SI project GUID> (from the projects table, dtools_project_id) to skip the search.`,
  );
}

// Unaggregated fetch — the only shape where every row carries its SIItemId.
async function fetchProject(id: string): Promise<{ project: any; items: Line[]; locations: Map<string, string> }> {
  const data = await call('GET', `/Subscribe/Projects?id=${encodeURIComponent(id)}`);
  const project = data?.Project ?? data;
  const items: Line[] = project?.Items ?? data?.Items ?? [];
  const locations = new Map<string, string>();
  for (const l of project?.Locations ?? []) locations.set(l.Id, l.FullName || l.Name);
  return { project, items, locations };
}

const money = (n?: number) => (typeof n === 'number' ? `$${n.toFixed(2)}` : '—');

function printProjectHeader(p: any) {
  console.log(`\nProject  ${p.Number} — ${p.Name}`);
  console.log(`  SI id     ${p.Id}`);
  console.log(`  Progress  ${p.Progress ?? '—'}${p.IsLocked ? '   (LOCKED)' : ''}${p.CheckedOutBy ? `   (checked out by ${p.CheckedOutBy})` : ''}`);
}

function printLines(lines: Line[], locations: Map<string, string>) {
  console.log(`\n${'SIItemId'.padEnd(38)} ${'Model'.padEnd(26)} ${'Location'.padEnd(30)} ${'Qty'.padStart(5)} ${'UnitCost'.padStart(11)} ${'UnitPrice'.padStart(11)} ${'Disc'.padStart(6)}  PriceType`);
  for (const l of lines) {
    console.log(
      `${String(l.SIItemId ?? '(none)').padEnd(38)} ${String(l.Model ?? '').slice(0, 26).padEnd(26)} ` +
      `${String(locations.get(l.LocationId ?? '') ?? '').slice(0, 30).padEnd(30)} ${String(l.Quantity ?? '').padStart(5)} ` +
      `${money(l.UnitCost).padStart(11)} ${money(l.UnitPrice).padStart(11)} ${String(l.Discount ?? '').padStart(6)}  ${l.PriceType ?? ''}`,
    );
  }
}

// ── commands ────────────────────────────────────────────────────────────────
async function cmdLines() {
  const p = await findProject(need('project'));
  const { project, items, locations } = await fetchProject(p.Id);
  printProjectHeader({ ...p, ...project });
  const model = str('model')?.toLowerCase();
  const lines = items.filter((l) => l.TypeId === 1 && (!model || String(l.Model ?? '').toLowerCase() === model));
  if (lines.length === 0) die(model ? `No product lines with model "${str('model')}".` : 'No product lines.');
  printLines(lines, locations);
  console.log(`\n${lines.length} product line(s). Pick ONE SIItemId for the push test.\n`);
}

async function cmdPush() {
  const projectNumber = need('project');
  const siItemId = need('si-item-id');
  const cost = num('cost');
  const price = num('price');
  if (cost === undefined && price === undefined) die('Pass --cost and/or --price.');

  const p = await findProject(projectNumber);
  const { project, items, locations } = await fetchProject(p.Id);
  printProjectHeader({ ...p, ...project });

  const line = items.find((l) => l.SIItemId === siItemId);
  if (!line) die(`SIItemId ${siItemId} not found on this project. Run \`lines\` first.`);
  console.log('\nBEFORE (save this to undo):');
  printLines([line], locations);

  const fieldIds: number[] = [];
  const update: Record<string, unknown> = { SIItemId: siItemId };
  if (cost !== undefined) { update.UnitCost = cost; fieldIds.push(FIELD_UNIT_COST); }
  if (price !== undefined) { update.UnitPrice = price; fieldIds.push(FIELD_UNIT_PRICE); }

  const payload = {
    ProjectId: p.Id,
    MessageId: crypto.randomUUID(),
    Date: new Date().toISOString(),
    UpdateProjectItems: [update],
    // Without this list SI overwrites EVERY item field — never omit it.
    UpdateProjectItemFieldIds: fieldIds,
  };

  console.log('\nPayload → POST /SI/Publish/Projects/Update');
  console.log(JSON.stringify(payload, null, 2));

  if (args.send !== true) {
    console.log('\nDry run — nothing sent. Add --send to publish this update.\n');
    return;
  }

  const res = await call('POST', '/Publish/Projects/Update', payload);
  console.log('\nResponse:', JSON.stringify(res, null, 2));
  const messageId = res?.MessageId ?? payload.MessageId;
  console.log(`\nSent. Track it with:\n  node scripts/test-dtools-price-push.mts status --message ${messageId}`);
  console.log(`Then check SI → the project's "Update from Integration" screen, and afterwards:\n  node scripts/test-dtools-price-push.mts verify --project ${projectNumber} --si-item-id ${siItemId}\n`);
}

async function cmdStatus() {
  const id = need('message');
  const s = await call('GET', `/Message/PublishedMessageStatus?messageId=${encodeURIComponent(id)}`);
  console.log('\nRaw:', JSON.stringify(s, null, 2));
  const code = Number(s?.StatusId);
  console.log(`\nStatus: ${STATUS[code] ?? `unknown (${s?.StatusId})`}`);
  if (s?.ImportedOn) console.log(`Imported on: ${s.ImportedOn}`);
  if (s?.ErrorMessage) console.log(`Error: ${s.ErrorMessage}`);
  console.log('');
}

async function cmdVerify() {
  const siItemId = need('si-item-id');
  const p = await findProject(need('project'));
  const { project, items, locations } = await fetchProject(p.Id);
  printProjectHeader({ ...p, ...project });
  const line = items.find((l) => l.SIItemId === siItemId);
  if (!line) die(`SIItemId ${siItemId} no longer on the project (deleted or replaced?).`);
  console.log('\nNOW:');
  printLines([line], locations);
  console.log(`\nUpdatedOn: ${line.UpdatedOn ?? '—'}`);
  console.log('Compare with BEFORE: did UnitCost change? Did UnitPrice move on its own (markup recompute)?');
  console.log("Note: Subscribe data reflects SI's last publish/check-in, so it may lag until someone checks the project in.\n");
}

// Write a review note into ONE line-item custom field (text fields only).
// Sends UpdateProjectItemFieldIds [100 + N], so cost/price/qty are never touched.
//   node scripts/test-dtools-price-push.mts note --project <num> --si-item-id <id> --field <N> --text "..."  [--send]
//   node scripts/test-dtools-price-push.mts note --project <num> --si-item-id <id> --field <N> --clear      [--send]
// CF1 is Priced From and must never be written, so it's excluded. Review notes go in CF14.
const TEXT_FIELDS = new Set<number>([
  ...range(2, 5), ...range(12, 14), ...range(15, 18), ...range(23, 49), ...range(59, 67),
]);
function range(a: number, b: number): number[] { return Array.from({ length: b - a + 1 }, (_, i) => a + i); }

async function cmdNote() {
  const projectNumber = need('project');
  const siItemId = need('si-item-id');
  const field = Number(need('field'));
  if (!TEXT_FIELDS.has(field)) {
    die(`--field ${field} is not a text custom field. Text fields: 2-5, 12-14 (long text), 15-18, 23-49, 59-67. CF1 (Priced From) is never writable; review notes use 14.`);
  }
  const clear = args.clear === true;
  const text = clear ? '' : need('text');
  if (!clear && text.trim() === '') die('Pass --text "..." or --clear.');

  const p = await findProject(projectNumber);
  const { project, items, locations } = await fetchProject(p.Id);
  printProjectHeader({ ...p, ...project });
  const line = items.find((l) => l.SIItemId === siItemId) as (Line & Record<string, unknown>) | undefined;
  if (!line) die(`SIItemId ${siItemId} not found on this project. Run \`lines\` first.`);
  printLines([line], locations);
  const key = `CustomField${field}`;
  console.log(`\nCurrent ${key}: ${JSON.stringify(line[key] ?? null)}`);
  console.log(`New     ${key}: ${JSON.stringify(text)}`);

  const payload = {
    ProjectId: p.Id,
    MessageId: crypto.randomUUID(),
    Date: new Date().toISOString(),
    UpdateProjectItems: [{ SIItemId: siItemId, [key]: text }],
    UpdateProjectItemFieldIds: [100 + field], // custom field only, nothing else on the line
  };
  console.log('\nPayload → POST /SI/Publish/Projects/Update');
  console.log(JSON.stringify(payload, null, 2));

  if (args.send !== true) {
    console.log('\nDry run — nothing sent. Add --send to publish this note.\n');
    return;
  }
  const res = await call('POST', '/Publish/Projects/Update', payload);
  console.log('\nResponse:', JSON.stringify(res, null, 2));
  const messageId = res?.MessageId ?? payload.MessageId;
  console.log(`\nSent. Track it with:\n  node scripts/test-dtools-price-push.mts status --message ${messageId}`);
  console.log('It applies on the next check-out in SI (check in first if you have it open).\n');
}

// Debug: print exactly what a read-only GET returns (first 3000 chars).
//   node scripts/test-dtools-price-push.mts raw --path "/Subscribe/Projects?pageSize=3&pageNumber=1"
async function cmdRaw() {
  const path = str('path') ?? '/Subscribe/Projects?includeImported=true&pageSize=3&pageNumber=1';
  if (!path.startsWith('/Subscribe/') && !path.startsWith('/Message/')) die('raw only allows read-only /Subscribe/ or /Message/ paths.');
  const data = await call('GET', path);
  console.log(`\nGET ${path}`);
  if (data && typeof data === 'object' && !Array.isArray(data)) console.log(`Top-level keys: ${Object.keys(data).join(', ')}`);
  if (Array.isArray(data)) console.log(`Top-level array, length ${data.length}`);
  console.log(JSON.stringify(data, null, 2).slice(0, 3000));
  console.log('');
}

const commands: Record<string, () => Promise<void>> = { lines: cmdLines, push: cmdPush, note: cmdNote, status: cmdStatus, verify: cmdVerify, raw: cmdRaw };
if (!cmd || !commands[cmd]) {
  console.log('Usage: node scripts/test-dtools-price-push.mts <lines|push|status|verify> [options]  (see header comment)');
  process.exit(cmd ? 1 : 0);
}
await commands[cmd]();
