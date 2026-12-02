/**
 * Branded PDF of a D-Tools Catalog Check run (Auto-Review page → Export PDF).
 *
 * A record of how the project's pricing looked when it was checked, and a
 * manual worklist for people who'd rather fix D-Tools from paper:
 *   1. Summary   — who/when, line counts, potential savings at the cheapest catalog vendor
 *   2. Action items — every line that needs something, with what to change and how
 *   3. All products — every product line by location with its status
 * A past review (Review history → Export PDF) also marks each action item New /
 * Updated / Still open and lists the notes that review cleared.
 * Landscape Letter, same brand band as the other exports (exportGrossMarginPDF.ts).
 */
import { PDFDocument, PDFPage, PDFFont, StandardFonts, rgb, PageSizes, type RGB, type PDFImage } from 'pdf-lib';
import { sanitizePdfText as sanitize } from './pdfText';
import type { ReviewLine, ReviewNoteRule, ReviewNotesResult } from '../lib/dtools/reviewNotes';
import instrataLogoUrl from '../assets/instrata-logo-white.png';

const NAVY = rgb(0.133, 0.196, 0.431);
const ORANGE = rgb(0.965, 0.553, 0.180);
const WHITE = rgb(1, 1, 1);
const LIGHT_GRAY = rgb(0.94, 0.945, 0.96);
const RULE_GRAY = rgb(0.86, 0.87, 0.9);
const DARK_GRAY = rgb(0.3, 0.3, 0.35);
const MID_GRAY = rgb(0.5, 0.5, 0.55);
const BLACK = rgb(0.1, 0.1, 0.1);
const RED = rgb(0.75, 0.15, 0.15);
const AMBER = rgb(0.75, 0.45, 0.05);
const BLUE = rgb(0.12, 0.35, 0.75);
const PURPLE = rgb(0.45, 0.2, 0.7);
const GREEN = rgb(0.1, 0.5, 0.25);

const [PAGE_W, PAGE_H] = [PageSizes.Letter[1], PageSizes.Letter[0]]; // landscape
const MARGIN = 36;
const CONTENT_W = PAGE_W - MARGIN * 2;
const BOTTOM = 40; // keep clear of the footer

const FINDING: Record<ReviewNoteRule, { label: string; color: RGB }> = {
  CHEAPER_SOURCE:      { label: 'Cheaper source',        color: AMBER },
  COST_MISMATCH:       { label: 'Cost mismatch',         color: RED },
  UNLISTED_VENDOR:     { label: 'Vendor not in catalog', color: AMBER },
  MISSING_PRICED_FROM: { label: 'Priced From blank',     color: AMBER },
  COST_VS_CATALOG:     { label: 'Cost vs catalog',       color: RED },
  NOT_IN_CATALOG:      { label: 'Not in catalog',        color: MID_GRAY },
  REVIEWED_PRICE:      { label: 'Reviewed price',        color: BLUE },
  CONFIRM_PRICE:       { label: 'Confirm price',         color: PURPLE },
  APPROVED:            { label: 'Approved as priced',    color: GREEN },
};

const usd = (n: number | null | undefined) =>
  typeof n === 'number' ? '$' + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '-';
const noteBody = (s: string) => s.replace(/^\[AR[^\]]*\]\s*/, '').trim();

/** Status shown for any line (rule, OK, skipped, or unpriced). */
function statusOf(l: ReviewLine): { label: string; color: RGB } {
  if (l.rule) return FINDING[l.rule];
  if (l.skipped) return { label: `Skipped (${l.skipped})`, color: MID_GRAY };
  if (!l.inCatalog) return { label: 'Not in catalog, unpriced', color: MID_GRAY };
  return { label: 'OK', color: GREEN };
}

/** Lines that need someone to do something (approved lines don't). */
const needsAction = (l: ReviewLine) => l.rule !== 'APPROVED' && (!!l.note || (!l.inCatalog && !l.skipped));

/** Dollars saved by buying at the cheapest catalog vendor, for lines flagged on cost. */
function savingsOf(l: ReviewLine): number {
  if (!l.note || !l.inCatalog || !l.cheapest || typeof l.unitCost !== 'number') return 0;
  const d = l.unitCost - l.cheapest.cost;
  return d > 0 ? d * (l.quantity || 1) : 0;
}

function wrap(text: string, font: PDFFont, size: number, maxW: number): string[] {
  const out: string[] = [];
  for (const para of sanitize(text).split('\n')) {
    let line = '';
    for (const word of para.split(/\s+/).filter(Boolean)) {
      const tryLine = line ? `${line} ${word}` : word;
      if (font.widthOfTextAtSize(tryLine, size) <= maxW) { line = tryLine; continue; }
      if (line) out.push(line);
      // Hard-break a single word wider than the column.
      let w = word;
      while (font.widthOfTextAtSize(w, size) > maxW && w.length > 1) {
        let cut = w.length - 1;
        while (cut > 1 && font.widthOfTextAtSize(w.slice(0, cut), size) > maxW) cut--;
        out.push(w.slice(0, cut));
        w = w.slice(cut);
      }
      line = w;
    }
    if (line) out.push(line);
  }
  return out.length ? out : [''];
}

function clip(text: string, font: PDFFont, size: number, maxW: number): string {
  let t = sanitize(text);
  if (font.widthOfTextAtSize(t, size) <= maxW) return t;
  while (t.length > 1 && font.widthOfTextAtSize(t + '...', size) > maxW) t = t.slice(0, -1);
  return t + '...';
}

async function fetchImageBytes(url: string): Promise<Uint8Array> {
  const res = await fetch(url);
  return new Uint8Array(await res.arrayBuffer());
}

interface Col { key: string; label: string; w: number; align?: 'right' }

/** A saved review from the history (one send to D-Tools). */
export interface CatalogCheckReviewInfo {
  number: number;     // Review #N
  sentAt: string;     // ISO
  status: string;     // D-Tools import status, as shown on the page
}

const CHANGE_TAG: Partial<Record<NonNullable<ReviewLine['change']>, { label: string }>> = {
  new:        { label: 'New in this review' },
  updated:    { label: 'Updated in this review' },
  still_open: { label: 'Still open from the last review' },
};

export async function exportCatalogCheckPDF(
  result: ReviewNotesResult,
  fallback: { projectNumber?: string; projectName?: string } = {},
  review?: CatalogCheckReviewInfo,
): Promise<void> {
  const lines = result.lines ?? [];
  // The function sends meta; the page's own project fields cover an older deploy.
  const meta = {
    projectNumber: result.meta?.projectNumber || fallback.projectNumber || '',
    projectName: result.meta?.projectName || fallback.projectName || '',
    dtoolsProjectName: result.meta?.dtoolsProjectName || '',
    ranAt: result.meta?.ranAt || new Date().toISOString(),
    ranBy: result.meta?.ranBy || '',
  };
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const italic = await pdf.embedFont(StandardFonts.HelveticaOblique);
  let logo: PDFImage | undefined;
  try { logo = await pdf.embedPng(await fetchImageBytes(instrataLogoUrl)); } catch { /* logo optional */ }

  const projectLabel = [meta.projectNumber, meta.projectName].filter(Boolean).join(' - ') || 'Project';
  const title = review ? `D-Tools Catalog Check - Review #${review.number}` : 'D-Tools Catalog Check';
  const ranAt = meta.ranAt ? new Date(meta.ranAt) : new Date();
  // A past review has five detail columns, so its date uses the short month.
  const ranAtLabel = ranAt.toLocaleString('en-US', { year: 'numeric', month: review ? 'short' : 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' });

  let page!: PDFPage;
  let y = 0;
  let repeatHeader: (() => void) | null = null;

  const text = (t: string, x: number, yy: number, f: PDFFont, size: number, color: RGB = BLACK) =>
    page.drawText(sanitize(t), { x, y: yy, size, font: f, color });
  const textRight = (t: string, xRight: number, yy: number, f: PDFFont, size: number, color: RGB = BLACK) => {
    const s = sanitize(t);
    page.drawText(s, { x: xRight - f.widthOfTextAtSize(s, size), y: yy, size, font: f, color });
  };

  const newPage = (first = false) => {
    page = pdf.addPage([PAGE_W, PAGE_H]);
    const bandH = first ? 64 : 34;
    page.drawRectangle({ x: 0, y: PAGE_H - bandH, width: PAGE_W, height: bandH, color: NAVY });
    page.drawRectangle({ x: 0, y: PAGE_H - bandH - 4, width: PAGE_W, height: 4, color: ORANGE });
    if (logo) {
      const w = first ? 150 : 90; const s = w / logo.width;
      page.drawImage(logo, { x: MARGIN, y: PAGE_H - bandH / 2 - (logo.height * s) / 2, width: w, height: logo.height * s });
    }
    if (first) {
      textRight(title, PAGE_W - MARGIN, PAGE_H - 30, bold, 18, WHITE);
      textRight(projectLabel, PAGE_W - MARGIN, PAGE_H - 50, font, 10, rgb(0.8, 0.84, 0.95));
      y = PAGE_H - 92;
    } else {
      textRight(`${title}  |  ${projectLabel}`, PAGE_W - MARGIN, PAGE_H - 22, font, 9, WHITE);
      y = PAGE_H - 58;
      repeatHeader?.();
    }
  };
  const ensure = (h: number) => { if (y - h < BOTTOM) newPage(); };

  const section = (label: string, sub?: string) => {
    ensure(60);
    page.drawRectangle({ x: MARGIN, y: y - 5, width: CONTENT_W, height: 20, color: LIGHT_GRAY });
    page.drawRectangle({ x: MARGIN, y: y - 5, width: 3, height: 20, color: ORANGE });
    text(label, MARGIN + 10, y + 1, bold, 10, NAVY);
    if (sub) textRight(sub, PAGE_W - MARGIN - 8, y + 1, italic, 8, MID_GRAY);
    y -= 26;
  };

  // ── Table helpers ──────────────────────────────────────────────────────────
  const colX = (cols: Col[]) => {
    const xs: number[] = [];
    let x = MARGIN;
    for (const c of cols) { xs.push(x); x += c.w; }
    return xs;
  };
  const tableHeader = (cols: Col[]) => {
    const xs = colX(cols);
    page.drawRectangle({ x: MARGIN, y: y - 4, width: CONTENT_W, height: 16, color: NAVY });
    cols.forEach((c, i) => {
      if (c.align === 'right') textRight(c.label, xs[i] + c.w - 4, y + 1, bold, 7.5, WHITE);
      else text(c.label, xs[i] + 4, y + 1, bold, 7.5, WHITE);
    });
    y -= 18;
  };
  /** Draw one row; each cell is wrapped lines + style. Returns nothing; advances y. */
  const tableRow = (
    cols: Col[],
    cells: Record<string, { lines: string[]; font?: PDFFont; color?: RGB; boldLines?: number }>,
    opts: { shade?: boolean } = {},
  ) => {
    const LH = 10;
    const rowLines = Math.max(1, ...cols.map((c) => cells[c.key]?.lines.length ?? 1));
    const h = rowLines * LH + 6;
    ensure(h);
    const xs = colX(cols);
    if (opts.shade) page.drawRectangle({ x: MARGIN, y: y - h + 10, width: CONTENT_W, height: h, color: rgb(0.975, 0.978, 0.985) });
    cols.forEach((c, i) => {
      const cell = cells[c.key];
      if (!cell) return;
      cell.lines.forEach((ln, j) => {
        const yy = y - j * LH;
        // boldLines: first N lines bold (item name), the rest regular gray (description).
        const sub = cell.boldLines !== undefined && j >= cell.boldLines;
        const f = cell.boldLines !== undefined ? (sub ? font : bold) : (cell.font ?? font);
        const color = sub ? DARK_GRAY : (cell.color ?? BLACK);
        if (c.align === 'right') textRight(ln, xs[i] + c.w - 4, yy, f, 8, color);
        else text(ln, xs[i] + 4, yy, f, 8, color);
      });
    });
    y -= h;
    page.drawLine({ start: { x: MARGIN, y: y + 10 }, end: { x: PAGE_W - MARGIN, y: y + 10 }, thickness: 0.4, color: RULE_GRAY });
  };

  // ════ Page 1: summary ══════════════════════════════════════════════════════
  newPage(true);

  // Run details
  const details: [string, string][] = [
    ['Project', projectLabel],
    ['D-Tools project', meta.dtoolsProjectName || '-'],
    [review ? 'Sent to D-Tools' : 'Checked', ranAtLabel],
    [review ? 'Sent by' : 'Run by', meta.ranBy || '-'],
    ...(review ? [['D-Tools status', review.status] as [string, string]] : []),
  ];
  const dColW = CONTENT_W / details.length;
  details.forEach(([k, v], i) => {
    const x = MARGIN + i * dColW;
    text(k.toUpperCase(), x, y, bold, 7, ORANGE);
    text(clip(v, font, 9.5, dColW - 12), x, y - 13, font, 9.5, BLACK);
  });
  y -= 36;

  // Totals
  const actionLines = lines.filter(needsAction);
  // Every line (incl. skipped S&H etc.) so it equals the sum of the location totals.
  const quotedCost = lines.reduce((s, l) => s + (typeof l.unitCost === 'number' ? l.unitCost * (l.quantity || 1) : 0), 0);
  const savings = lines.reduce((s, l) => s + savingsOf(l), 0);
  const tiles: { value: string; label: string; color: RGB }[] = [
    { value: String(result.summary.linesChecked), label: 'Lines checked', color: NAVY },
    { value: String(lines.filter((l) => (!l.rule && l.inCatalog && !l.skipped) || l.rule === 'APPROVED').length), label: 'Match or approved', color: GREEN },
    { value: String(actionLines.length), label: 'Need attention', color: AMBER },
    { value: String(lines.filter((l) => l.rule === 'CONFIRM_PRICE').length), label: 'Price confirmations', color: PURPLE },
    { value: String(lines.filter((l) => !l.inCatalog && !l.skipped && !l.input?.reviewed_cost && !l.input?.confirm_requested && l.rule !== 'APPROVED').length), label: 'Not in catalog, unpriced', color: MID_GRAY },
    { value: usd(quotedCost), label: 'Quoted product cost', color: NAVY },
    { value: usd(savings), label: 'Potential savings', color: savings > 0 ? GREEN : MID_GRAY },
  ];
  const gap = 8;
  const tileW = (CONTENT_W - gap * (tiles.length - 1)) / tiles.length;
  tiles.forEach((t, i) => {
    const x = MARGIN + i * (tileW + gap);
    page.drawRectangle({ x, y: y - 40, width: tileW, height: 48, color: LIGHT_GRAY });
    page.drawRectangle({ x, y: y - 40, width: tileW, height: 2, color: t.color });
    const size = t.value.length > 10 ? 13 : 16;
    text(t.value, x + 8, y - 14, bold, size, t.color);
    text(t.label, x + 8, y - 30, font, 7.5, DARK_GRAY);
  });
  y -= 58;
  text(
    'Potential savings: buying flagged lines from the cheapest catalog vendor. Notes go to the Review Notes column in D-Tools SI; this check never changes cost or price.',
    MARGIN, y, italic, 7.5, MID_GRAY,
  );
  y -= 22;

  // ════ Action items ════════════════════════════════════════════════════════
  const ACOLS: Col[] = [
    { key: 'n', label: '#', w: 22 },
    { key: 'loc', label: 'Location', w: 92 },
    { key: 'item', label: 'Item', w: 150 },
    { key: 'qty', label: 'Qty', w: 30, align: 'right' },
    { key: 'cost', label: 'Unit cost', w: 62, align: 'right' },
    { key: 'pf', label: 'Priced From', w: 70 },
    { key: 'finding', label: 'Finding', w: 86 },
    { key: 'todo', label: 'What to change', w: CONTENT_W - (22 + 92 + 150 + 30 + 62 + 70 + 86) },
  ];
  section('Action items', `${actionLines.length} line${actionLines.length === 1 ? '' : 's'} need attention`);
  if (actionLines.length === 0) {
    text('Nothing to change: every checked line matches the catalog.', MARGIN + 4, y, font, 9, GREEN);
    y -= 20;
  } else {
    repeatHeader = () => tableHeader(ACOLS);
    tableHeader(ACOLS);
    actionLines.forEach((l, i) => {
      const st = statusOf(l);
      const w = (k: string) => ACOLS.find((c) => c.key === k)!.w - 8;
      const todo = l.note ? noteBody(l.note) : 'Not in the catalog. Confirm the cost with the vendor or a quote, or add the product to the catalog.';
      const nameLines = wrap(`${l.manufacturer} ${l.model}`, bold, 8, w('item'));
      const tag = review && l.change ? CHANGE_TAG[l.change] : undefined;
      const findingLines = wrap(st.label, bold, 8, w('finding'));
      tableRow(ACOLS, {
        n: { lines: [String(i + 1)], color: MID_GRAY },
        loc: { lines: wrap(l.location || '-', font, 8, w('loc')).slice(0, 3), color: DARK_GRAY },
        item: {
          lines: [...nameLines, ...(l.description ? wrap(l.description, font, 8, w('item')).slice(0, 2) : [])],
          boldLines: nameLines.length,
        },
        qty: { lines: [l.quantity ? String(l.quantity) : '-'] },
        cost: { lines: [usd(l.unitCost)] },
        pf: { lines: wrap(l.pricedFrom || 'blank', font, 8, w('pf')).slice(0, 2), color: l.pricedFrom ? BLACK : MID_GRAY },
        // Past review: the change tag sits under the finding, in regular gray.
        finding: tag
          ? { lines: [...findingLines, ...wrap(tag.label, font, 8, w('finding'))], boldLines: findingLines.length, color: st.color }
          : { lines: findingLines, font: bold, color: st.color },
        todo: { lines: wrap(todo, font, 8, w('todo')) },
      }, { shade: i % 2 === 1 });
    });
    repeatHeader = null;
    y -= 10;
  }

  // ════ Notes cleared (past review only) ════════════════════════════════════
  const cleared = review ? lines.filter((l) => l.change === 'cleared') : [];
  if (cleared.length) {
    const CCOLS: Col[] = [
      { key: 'n', label: '#', w: 22 },
      { key: 'loc', label: 'Location', w: 110 },
      { key: 'item', label: 'Item', w: 190 },
      { key: 'was', label: 'Note cleared (the line was fixed)', w: CONTENT_W - (22 + 110 + 190) },
    ];
    ensure(90);
    section('Notes cleared in this review', `${cleared.length} line${cleared.length === 1 ? '' : 's'} fixed since the last review`);
    repeatHeader = () => tableHeader(CCOLS);
    tableHeader(CCOLS);
    cleared.forEach((l, i) => {
      const w = (k: string) => CCOLS.find((c) => c.key === k)!.w - 8;
      tableRow(CCOLS, {
        n: { lines: [String(i + 1)], color: MID_GRAY },
        loc: { lines: wrap(l.location || '-', font, 8, w('loc')).slice(0, 3), color: DARK_GRAY },
        item: { lines: wrap(`${l.manufacturer} ${l.model}`, bold, 8, w('item')), font: bold },
        was: { lines: wrap(l.previousNote ? noteBody(l.previousNote) : '-', font, 8, w('was')), color: GREEN },
      }, { shade: i % 2 === 1 });
    });
    repeatHeader = null;
    y -= 10;
  }

  // ════ All products by location ════════════════════════════════════════════
  const PCOLS: Col[] = [
    { key: 'item', label: 'Item', w: 250 },
    { key: 'qty', label: 'Qty', w: 34, align: 'right' },
    { key: 'cost', label: 'Unit cost', w: 66, align: 'right' },
    { key: 'ext', label: 'Ext. cost', w: 74, align: 'right' },
    { key: 'pf', label: 'Priced From', w: 86 },
    { key: 'best', label: 'Cheapest in catalog', w: 110 },
    { key: 'status', label: 'Status', w: CONTENT_W - (250 + 34 + 66 + 74 + 86 + 110) },
  ];
  ensure(140); // new page only when the section header + a few rows won't fit
  section('All products by location', `${lines.length} product line${lines.length === 1 ? '' : 's'}`);
  const order: string[] = [];
  const byLoc = new Map<string, ReviewLine[]>();
  for (const l of lines) {
    const k = l.location || 'No location';
    if (!byLoc.has(k)) { byLoc.set(k, []); order.push(k); }
    byLoc.get(k)!.push(l);
  }
  for (const loc of order) {
    const group = byLoc.get(loc)!;
    const locTotal = group.reduce((s, l) => s + (typeof l.unitCost === 'number' ? l.unitCost * (l.quantity || 1) : 0), 0);
    ensure(48);
    repeatHeader = null;
    text(clip(loc, bold, 9.5, CONTENT_W - 120), MARGIN, y, bold, 9.5, NAVY);
    textRight(usd(locTotal), PAGE_W - MARGIN, y, bold, 9, NAVY);
    y -= 14;
    repeatHeader = () => {
      text(`${clip(loc, bold, 9.5, CONTENT_W - 120)} (continued)`, MARGIN, y, bold, 9.5, NAVY);
      y -= 14;
      tableHeader(PCOLS);
    };
    tableHeader(PCOLS);
    group.forEach((l, i) => {
      const st = statusOf(l);
      const w = (k: string) => PCOLS.find((c) => c.key === k)!.w - 8;
      const best = l.cheapest ? `${l.cheapest.vendor} ${usd(l.cheapest.cost)}${l.cheapest.promo ? ' (promo)' : ''}` : '-';
      const ext = typeof l.unitCost === 'number' ? usd(l.unitCost * (l.quantity || 1)) : '-';
      tableRow(PCOLS, {
        item: { lines: [clip(`${l.manufacturer} ${l.model}`, bold, 8, w('item'))], font: bold },
        qty: { lines: [l.quantity ? String(l.quantity) : '-'] },
        cost: { lines: [usd(l.unitCost)] },
        ext: { lines: [ext] },
        pf: { lines: [clip(l.pricedFrom || 'blank', font, 8, w('pf'))], color: l.pricedFrom ? BLACK : MID_GRAY },
        best: { lines: [clip(best, font, 8, w('best'))], color: DARK_GRAY },
        status: { lines: [clip(st.label, bold, 8, w('status'))], font: bold, color: st.color },
      }, { shade: i % 2 === 1 });
    });
    repeatHeader = null;
    y -= 12;
  }

  // ── Footers (page X of Y) ───────────────────────────────────────────────────
  const pages = pdf.getPages();
  const generated = new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });
  pages.forEach((p, i) => {
    p.drawRectangle({ x: 0, y: 0, width: PAGE_W, height: 6, color: ORANGE });
    p.drawText(sanitize(`Instrata Project Tools - ${title} - ${projectLabel} - Generated ${generated}`), {
      x: MARGIN, y: 16, size: 7.5, font: italic, color: MID_GRAY,
    });
    const pg = `Page ${i + 1} of ${pages.length}`;
    p.drawText(pg, { x: PAGE_W - MARGIN - italic.widthOfTextAtSize(pg, 7.5), y: 16, size: 7.5, font: italic, color: MID_GRAY });
  });

  // ── Save & download ────────────────────────────────────────────────────────
  const bytes = await pdf.save();
  const blob = new Blob([bytes as Uint8Array<ArrayBuffer>], { type: 'application/pdf' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  const stamp = `${ranAt.getFullYear()}-${String(ranAt.getMonth() + 1).padStart(2, '0')}-${String(ranAt.getDate()).padStart(2, '0')}`;
  const reviewPart = review ? ` - Review ${review.number}` : '';
  a.download = sanitize(`${meta.projectNumber || 'Project'} - D-Tools Catalog Check${reviewPart} - ${stamp}.pdf`).replace(/[\\/:*?"<>|]/g, '-');
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
