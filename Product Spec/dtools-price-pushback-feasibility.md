# D-Tools Price Push-Back — Feasibility

**Branch:** `explore/dtools-price-pushback` · **Date:** 2026-12-01 · **Status:** research only, no code yet

## Question

When Auto-Review flags a price discrepancy between the product catalog and a project line item (`COST_DEVIATION_FROM_CATALOG` in `app/src/utils/reviewEngine.ts`), can a user click to push the corrected price back into the D-Tools SI project through the API? This is a deliberate, user-triggered action, not an automatic one.

## Short answer

**Yes. The current SI API supports it, with two caveats that shape the design:**

1. It is **asynchronous**. We post a message, D-Tools queues it, and SI applies it later. It is not a direct database write.
2. For projects created in SI (all of ours), the update most likely lands in SI's **"Update from Integration"** screen. Someone in SI then reviews and applies it. That matches the "not automatic" goal, but the change is not live until someone accepts it in SI.

## What the API offers

Source: the SI OpenAPI spec at `https://api.d-tools.com/SI/openapi/v1.json` (the `/SI/doc` pages render this file in the browser).

### `POST /SI/Publish/Projects/Update`: "Update an existing project in SI"

Body (`UpdateProject`), only the fields that matter here:

| Field | Notes |
|---|---|
| `ProjectId` | SI project GUID (required). We already store it from the sync. |
| `MessageId` | GUID we generate. Used to track status. |
| `UpdateProjectItems[]` | Lines to change. Matched by **`SIItemId`** or **`ComponentId`**. |
| `UpdateProjectItems[].UnitCost` | ✅ settable |
| `UpdateProjectItems[].UnitPrice` | ✅ settable (includes discount) |
| `UpdateProjectItems[].Discount` | ✅ settable |
| `UpdateProjectItemFieldIds[]` | Whitelist of fields to touch. **UnitCost = 13, UnitPrice = 14, Discount = 15.** If omitted, *all* item fields get overwritten, so always send this. |

Minimal price-only update:

```json
{
  "ProjectId": "<si project guid>",
  "MessageId": "<new guid>",
  "Date": "2026-12-01T00:00:00Z",
  "UpdateProjectItems": [
    { "SIItemId": "<si item id>", "UnitCost": 412.50 }
  ],
  "UpdateProjectItemFieldIds": [13]
}
```

Response: `{ "MessageId": "...", "Message": "..." }`.

### `GET /SI/Message/PublishedMessageStatus?messageId=…`

`StatusId`: **1 = Pending, 2 = Imported, 3 = Failed** (with `ErrorMessage`), plus `ImportedOn`. This lets us show "Sent → Applied in D-Tools / Failed" on the review flag.

### Other relevant endpoints

- `POST /Publish/Projects/NewChangeOrder`: publishes or updates a change order on an existing project. This is the route for **approved/locked** projects, where line edits normally go through a CO.
- `POST /Publish/ProductCatalogs`: pushes catalog products (`Msrp`, `UnitCost`, `UnitPrice`, `PurchaseCost`) to SI. This fixes the **catalog** side, not the project.

## How SI applies it (D-Tools help center)

- Per the SI API Overview article, when a published project already exists in SI, it is routed to the **Update from Integration** screen, "where changes can be reviewed and applied."
- SI Integration Settings include an automation option. SI Server polls every **4 hours**, and the "Update Project" auto-apply covers projects *created via the integration*. Our projects are created in SI, so expect manual review in SI.
- "Create revision on update project" can be turned on so each push creates a project revision. That gives us an audit trail on the D-Tools side.
- Race condition noted in the docs: if another user publishes the project mid-processing, marking it imported fails with "Another SI user has updated this project…".

Sources: https://docs.d-tools.com/en/articles/9225625-d-tools-si-api-overview, https://docs.d-tools.com/en/articles/9225701-manage-integration-settings-in-si

## Gaps on our side

1. **We don't keep `SIItemId`.** `dtools-project-lookup` already pulls the un-grouped payload (`/Subscribe/Projects?id=…` with no `aggregateBy`), so every unit row has `SIItemId`. But `buildBomFromDtools` collapses rows by manufacturer + model, and the review CSV path never had IDs. A push-back needs one of these:
   - store `si_item_ids text[]` (plus `dtools_project_id`) on each BoM line during sync, or
   - re-fetch the project at push time and resolve model → `SIItemId`s fresh. This is simpler and never stale, so it is the recommended option.
2. **One flag covers many lines.** `COST_DEVIATION_FROM_CATALOG` is de-duplicated per model, but a model can appear on many SI lines across locations. The push sends one `UpdateProjectItems` entry per `SIItemId`.
3. **Cost vs. price.** The flag compares *unit cost* to catalog cost. Pushing only `UnitCost` changes margin, not the customer price. Pushing `UnitPrice` changes the quote. The UI should make this explicit (default: cost only).
4. **API key scope.** Keys are per SI user and per integration. The key in `DTOOLS_API_KEY` must belong to an integration allowed to publish, not just subscribe. Not yet verified.

## Unknowns to test before building

These are not answered by the docs. Test them against one throwaway SI project:

- [ ] Does an `Update` against an SI-created project show up in *Update from Integration*, or get applied silently?
- [ ] What happens if the project is **checked out** by someone in SI? (Archive and lock endpoints say "must be checked in"; Update doesn't say.)
- [ ] Is an Update on an **approved/locked** project rejected (`StatusId = 3`), or does it need `NewChangeOrder` instead?
- [ ] Does SI recompute sell price from a new `UnitCost` using the item's price type/markup, or hold `UnitPrice` fixed?
- [ ] Does our current API key have publish rights?

`scripts/test-dtools-price-push.mts` answers all five. It is read-only unless `--send` is passed, and it only ever pushes one `SIItemId`:

1. `$env:DTOOLS_API_KEY = Get-Clipboard`
2. `node scripts/test-dtools-price-push.mts lines --project <number> --model <model>`: lists lines with `SIItemId`, cost, price and price type.
3. `node scripts/test-dtools-price-push.mts push --project <number> --si-item-id <id> --cost <n>`: dry run. Prints the BEFORE values (keep these to undo) and the payload.
4. Same command plus `--send`: publishes the change and prints the `MessageId`. A failure here with 401/403 answers the API-key question.
5. `node scripts/test-dtools-price-push.mts status --message <id>`: Pending / Imported / Failed. A Failed result on an approved project answers the change-order question.
6. In SI: look for the change in *Update from Integration*. Try once with the project checked out.
7. `node scripts/test-dtools-price-push.mts verify --project <number> --si-item-id <id>`: did cost change, and did price move with it? Subscribe data only refreshes after SI publishes the project again (check-in), so this can lag.

Undo: run `push --send` again with the BEFORE values.

### Test results

Test project **PREMI-0006** (Budgetary), line QB55C / Eric's Office, SIItemId `777447b2-fe4f-4908-83b8-4faabebba27c`.
Before: UnitCost $730.00, UnitPrice $1042.86, PriceType A. Pushed UnitCost → $701.00 with field ids `[13]`.

- [x] **API key has publish rights.** The sync's `DTOOLS_API_KEY` was accepted on `POST /Publish/Projects/Update` ("Project updated successfully.") on 2026-12-01.
- **D-Tools assigns its own MessageId.** The response returned `467b03a0-…`, not the `b2ad6625-…` we sent. Store the *response* MessageId for status checks.
- [x] Status right after sending: `TypeId 12` (UpdateProject), `StatusId 1` (**Pending**). D-Tools holds the update until SI picks it up.
- [x] **Applied automatically when the project was opened in SI.** No review or accept step. The line then shows in SI's *Compare and Sync with Catalog* window as a "Pricing Difference" (project vs. SI catalog). That looks identical to an ordinary catalog price drift and gives no source or reason, and the team routinely dismisses that window.
  - Risk: clicking *Update from Catalog* in that window reverts the pushed cost back to SI's catalog value.
  - In the real use case (pushing the Project Tools catalog cost), the line only shows as a difference if the Project Tools catalog is ahead of SI's catalog. If they match, the push *removes* the difference.
  - **Gap: no source context in SI.** Candidate carriers: `POST /Publish/Projects/ProjectComments` (array of `{ProjectId, Comment, CommentedBy}`), and a dedicated line-item custom field set in the same Update (field id `100 + N`).
- [x] **Review note via custom field works.** `note` (field ids `[100 + N]` only) landed on the QB55C line and showed in the SI layout column next to cost, price and margin after a check-in/check-out. No other line fields changed. (Test gotcha: PowerShell double quotes eat `$703`-style amounts, so use single quotes. This doesn't apply to the edge function.)
- [x] **Custom-field-only update stays out of *Compare and Sync with Catalog*.** Nothing new was listed after the note landed.
- [ ] Did UnitPrice recompute (≈ $1001.43 at the same markup) or stay $1042.86?
- [x] **Checked-out behavior:** a second push ($703) sent while the project was checked out stayed **Pending** until the project was checked in and then checked out again. Our integration exchanges with the API queue on check-in/check-out. So updates can be queued against a checked-out project at any time, and they land the next time someone checks it out.
- [ ] Approved/locked project behavior:
- Key gotcha: Subscribe only sees projects exported to the key's own integration. A key from another integration returns empty lists and 404s, not a 401.

## Proposed shape (if we proceed)

1. Auto-Review flag row → **"Push catalog cost to D-Tools"** button (admin/engineer, never automatic). A confirm dialog shows the model, the affected line count, old → new cost, and whether price is also changing.
2. New edge function `dtools-push-price`: re-fetch the project, resolve `SIItemId`s for the model, POST `Publish/Projects/Update` with `UpdateProjectItemFieldIds: [13]` (or `[13,14]`), store `MessageId` on the flag.
3. Store status on `review_flags` (new columns: `dtools_message_id`, `dtools_push_status`, `dtools_pushed_at`, `dtools_pushed_by`). The flag shows *Sent → Awaiting SI review → Applied / Failed*. Poll `PublishedMessageStatus` on page load.
4. On *Applied*, the next D-Tools sync pulls the new cost and the flag resolves through normal `diff_status` logic.
5. Approved projects: disable the button, or route through `NewChangeOrder` (phase 2).

## Direction change (2026-12-01): write review notes, not prices

Decision (Seth): don't change pricing on anyone's project. ICs may have prices there for a reason. Instead, after Auto-Review runs, write each line's review findings into a **dedicated line-item custom field** in SI. A **"Review" layout** in SI shows that column next to the lines, so the IC sees every comment line by line and fixes their own estimate. The tool flags; the person fixes.

Why it fits what we learned:
- The same `Publish/Projects/Update` call works, but with `UpdateProjectItemFieldIds: [100 + N]` (custom field N only). Cost, price and quantity are never touched.
- A custom field isn't part of SI's catalog comparison, so it shouldn't trip the *Compare and Sync with Catalog* popup. **To confirm in testing.**
- Queued notes wait for the next check-out, so notes can be written whenever the review runs, even while the IC has the project open.

Design notes:
- **Field choice: Custom Field 14** (long text, API field id 114), confirmed by Seth. CF1 is Priced From and is never written; the code refuses it. Original guidance: an unused item custom field, named in SI (e.g. "Review Notes"). Long-text fields are CF12–14; plain text fields are CF1–5, 15–18, 23–49 and 59–67. CF6–8/50–58 are numbers, CF9–11 are dates, and CF19–22/68–75 are yes/no. The SI admin needs to confirm it isn't used on proposals or reports.
- **Mapping flags to lines:** line-level flags (cost deviation, zero price, not in catalog, labor hours) go to every `SIItemId` of that model in the un-grouped Subscribe payload. Project-level flags (margin floors, missing project data) go in a project comment (`Publish/Projects/ProjectComments`) instead.
- **Re-runs:** each run writes the full current note per flagged line, and writes `""` to lines that carried a note last time but are now clean. The Subscribe payload returns `CustomField1..75` on each item, so we can tell which lines currently have notes.
- **Note format:** short and sortable, e.g. `[AR 12/01 · MOD] Cost $703.00 is 3.7% under catalog $730.00`. Multiple findings on one line are separated by ` | `.
- **Optional later:** a yes/no custom field (e.g. "Review: intentional") the IC ticks in SI. We read it back on sync and mark that flag *waived*, so the IC can answer a note without leaving SI.
- **Lines deleted while an update is queued:** the update may come back `Failed` for that item. Check `PublishedMessageStatus` and surface it.

### Build status (2026-12-01)

Scaffolded on this branch. See the `dtools-review-notes` entry in `PROJECT_DOCS.md`:
- `supabase/functions/dtools-review-notes/catalogCheck.ts`: the per-line check (pure, verified by `scripts/verify-catalog-check.mts`).
- `supabase/functions/dtools-review-notes/index.ts`: runs the check on the live project, then dry-runs or publishes the notes.
- `supabase/migrations/add_dtools_review_notes.sql`: config keys + push log.
- `app/src/lib/dtools/reviewNotes.ts`: client wrapper (no UI yet).

## Verdict

Realistic and fairly small: one edge function, a few columns, one button. Most of the work is the one-time test above. The main product decision is accepting that "push" means "send to SI for someone to approve," which fits the stated non-automatic goal.
