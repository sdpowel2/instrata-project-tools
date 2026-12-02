// Calls the deployed dtools-review-notes edge function as YOU (your Project
// Tools login), and prints what it would write into the SI Review Notes field.
//
//   node scripts/preview-review-notes.mts <projectId>            dry run (default, sends nothing)
//   node scripts/preview-review-notes.mts <projectId> --status   latest publish's D-Tools status
//
// Your login token is read from $env:PT_JWT. To set it: in the Project Tools tab
// of your browser, open DevTools (F12) > Console and run
//   copy(JSON.parse(localStorage.getItem('sb-zeuceafbaufpuwpczcth-auth-token')).access_token)
// then in PowerShell:  $env:PT_JWT = Get-Clipboard
// The token expires after about an hour; repeat if you get a 401.
//
// Sending is deliberately not offered here; this script only previews.

const URL_ = 'https://zeuceafbaufpuwpczcth.supabase.co/functions/v1/dtools-review-notes';

const args = process.argv.slice(2);
const projectId = args.find((a) => !a.startsWith('--'));
const wantStatus = args.includes('--status');
const jwt = (process.env.PT_JWT ?? '').trim();

if (!projectId) { console.error('Usage: node scripts/preview-review-notes.mts <projectId> [--status]'); process.exit(1); }
if (!jwt) { console.error('PT_JWT is not set. See the header of this script for how to load your token.'); process.exit(1); }

async function main() {
const res = await fetch(URL_, {
  method: 'POST',
  headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' },
  body: JSON.stringify(wantStatus ? { projectId, action: 'status' } : { projectId, action: 'run', send: false }),
});
const data: any = await res.json().catch(() => ({}));
if (!res.ok) {
  console.error(`HTTP ${res.status}: ${data?.error ?? data?.message ?? JSON.stringify(data)}`);
  process.exitCode = 1;
  return;
}

if (wantStatus) {
  console.log(JSON.stringify(data.push, null, 2));
  return;
}

const s = data.summary ?? {};
console.log(`\nDry run: nothing was sent. Notes field: CF${data.field ?? '(not set)'}`);
console.log(`Lines checked: ${s.linesChecked}   notes to set: ${s.notesToSet}   to clear: ${s.notesToClear}   unchanged: ${s.unchanged}   conflicts: ${s.conflicts}`);
console.log(`Outcomes: ${Object.entries(s.counts ?? {}).map(([k, v]) => `${k}=${v}`).join('  ')}`);

const notes: any[] = data.notes ?? [];
if (!notes.length) console.log('\nNo notes: every checked line matches the catalog.');
for (const n of notes) {
  console.log(`\n${n.manufacturer} ${n.model}${n.location ? `  (${n.location})` : ''}  [${n.rule}]`);
  console.log(`  ${n.note}`);
}
if (data.conflicts?.length) {
  console.log(`\nSkipped (field already holds someone's own text): ${data.conflicts.join(', ')}`);
}
}

await main();
