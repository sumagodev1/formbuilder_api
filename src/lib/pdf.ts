import fs from 'fs';
import PDFDocument from 'pdfkit';
import { config } from '../config';
import { logger } from './logger';

/*
 * A PDF of one table: a title and a few lines about what it holds, then the rows, on A4 landscape pages with the header
 * row repeated on each page and "Page n of m" at the foot. Up to TABLE_MAX_COLUMNS columns are laid out as a table;
 * wider exports are laid out one record per block (label and value pairs, two to a line), which stays readable where a
 * table of narrow columns would not.
 *
 * Fonts: the TrueType font of PDF_FONT_FILE (and PDF_FONT_BOLD_FILE) when set, which prints every script it covers
 * (Devanagari and the other Indian scripts are shaped properly). Without it, the standard PDF font (Helvetica) carries Latin
 * letters only (Windows-1252) and any other character is printed as "?". Excel and CSV keep text in every script.
 */
export interface PdfTable {
  title: string;
  /* Lines under the title (what was exported, the filters, by whom). */
  about?: string[];
  header: string[];
  body: string[][];
  /* Columns aligned right (counts). */
  numeric?: boolean[];
  /* At the foot of each page, left (the right holds the page number). */
  footer?: string;
}

export const TABLE_MAX_COLUMNS = 10;

const PAGE = { margin: 36, footer: 22 };
/* The names the fonts are registered under in each document. */
const FONT = { regular: 'Body', bold: 'Bold', size: 8, title: 15, about: 8.5 };
const PAD = { x: 4, y: 3 };
const COLOR = { text: '#1f1f1f', muted: '#6b6b6b', line: '#d9d9d9', headFill: '#efe9e3', zebra: '#f8f6f4', accent: '#8a3b12' };
/* A cell never grows taller than this: longer text is cut with an ellipsis (the full text is in Excel and CSV). */
const MAX_CELL_HEIGHT = 160;
const MAX_CELL_CHARS = 1500;

const WIN_1252 = '€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ';
const UNSUPPORTED = new RegExp(`[^\\n\\x20-\\x7e\\xa0-\\xff${WIN_1252}]+`, 'g');

/* Text as printed: with the standard font, characters it lacks become "?". */
export function pdfText(v: unknown, unicode = false): string {
  const s = (v === null || v === undefined ? '' : String(v)).replace(/\r\n?/g, '\n').replace(/\t/g, ' ').slice(0, MAX_CELL_CHARS);
  return unicode ? s : s.replace(/₹/g, 'Rs.').replace(UNSUPPORTED, '?');
}

/* The configured font files, read once (null: none configured, or a file could not be read). */
let fontFiles: { regular: Buffer; bold: Buffer } | null | undefined;
function configuredFonts(): { regular: Buffer; bold: Buffer } | null {
  if (fontFiles !== undefined) return fontFiles;
  const { regular, bold } = config.pdfFont;
  fontFiles = null;
  if (regular) {
    try {
      const r = fs.readFileSync(regular);
      fontFiles = { regular: r, bold: bold && bold !== regular ? fs.readFileSync(bold) : r };
    } catch (err) {
      logger.warn({ err }, 'PDF_FONT_FILE could not be read: PDFs use the standard font (Latin letters only)');
    }
  }
  return fontFiles;
}

type Doc = PDFKit.PDFDocument;

export function toPdf(t: PdfTable, opts: { compress?: boolean } = {}): Promise<Buffer> {
  const doc: Doc = new PDFDocument({
    size: 'A4',
    layout: 'landscape',
    margins: { top: PAGE.margin, left: PAGE.margin, right: PAGE.margin, bottom: PAGE.margin + PAGE.footer },
    bufferPages: true,
    compress: opts.compress ?? true,
    info: { Title: t.title, Creator: 'Forms Platform' },
  });
  const files = configuredFonts();
  doc.registerFont(FONT.regular, files ? files.regular : 'Helvetica');
  doc.registerFont(FONT.bold, files ? files.bold : 'Helvetica-Bold');
  const text = (v: unknown) => pdfText(v, !!files);
  const done = new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });

  const header = t.header.map(text);
  const body = t.body.map((r) => header.map((_, i) => text(r[i])));
  const left = PAGE.margin;
  const width = doc.page.width - PAGE.margin * 2;
  const bottom = () => doc.page.height - doc.page.margins.bottom;

  /* Title and the lines about the export, on the first page. */
  let y = PAGE.margin;
  doc.font(FONT.bold).fontSize(FONT.title).fillColor(COLOR.text);
  doc.text(text(t.title), left, y, { width });
  y = doc.y + 4;
  doc.font(FONT.regular).fontSize(FONT.about).fillColor(COLOR.muted);
  for (const line of t.about ?? []) {
    doc.text(text(line), left, y, { width });
    y = doc.y + 1;
  }
  y += 10;

  if (!body.length) {
    doc.font(FONT.regular).fontSize(10).fillColor(COLOR.muted).text('Nothing matches: no rows to show.', left, y, { width });
  } else if (header.length <= TABLE_MAX_COLUMNS) {
    drawTable(doc, header, body, t.numeric ?? [], left, width, y, bottom);
  } else {
    drawRecords(doc, header, body, left, width, y, bottom);
  }

  /* Page numbers (and the footer text) on every page. */
  const range = doc.bufferedPageRange();
  for (let i = 0; i < range.count; i++) {
    doc.switchToPage(range.start + i);
    const base = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;
    const fy = doc.page.height - PAGE.margin - 8;
    doc.font(FONT.regular).fontSize(7.5).fillColor(COLOR.muted);
    if (t.footer) doc.text(text(t.footer), left, fy, { width: width - 90, lineBreak: false, ellipsis: true });
    doc.text(`Page ${i + 1} of ${range.count}`, left + width - 90, fy, { width: 90, align: 'right', lineBreak: false });
    doc.page.margins.bottom = base;
  }
  doc.end();
  return done;
}

/* Column widths from the content: each column as wide as its longest line (within limits), scaled to the page. */
function columnWidths(doc: Doc, header: string[], body: string[][], width: number): number[] {
  const sample = body.slice(0, 300);
  const longest = (s: string) => Math.max(0, ...s.split('\n').map((l) => doc.widthOfString(l.slice(0, 120))));
  const natural = header.map((h, c) => {
    doc.font(FONT.bold).fontSize(FONT.size);
    /* A header may wrap on spaces, but its longest word must fit. */
    const head = Math.max(longest(h) * 0.6, ...h.split(/\s+/).map((w) => doc.widthOfString(w)));
    doc.font(FONT.regular).fontSize(FONT.size);
    const cells = Math.max(0, ...sample.map((r) => longest(r[c] ?? '')));
    return Math.min(Math.max(head, cells, 24) + PAD.x * 2, 260);
  });
  const sum = natural.reduce((a, b) => a + b, 0);
  /* Room to spare: the columns widen, but a table of few short columns stays compact (at least half the page). */
  if (sum <= width) {
    const target = Math.min(width, Math.max(sum * 1.4, width * 0.55));
    return natural.map((w) => (w * target) / sum);
  }
  /* Too wide: narrow columns keep their width, the others share what is left. */
  const fair = width / natural.length;
  const small = natural.filter((w) => w <= fair);
  const kept = small.reduce((a, b) => a + b, 0);
  const wide = natural.filter((w) => w > fair).reduce((a, b) => a + b, 0);
  return natural.map((w) => (w <= fair ? w : (w * (width - kept)) / wide));
}

function cellHeight(doc: Doc, text: string, width: number): number {
  return Math.min(doc.heightOfString(text || ' ', { width: width - PAD.x * 2 }), MAX_CELL_HEIGHT);
}

function drawTable(doc: Doc, header: string[], body: string[][], numeric: boolean[], left: number, width: number, top: number, bottom: () => number): number {
  const widths = columnWidths(doc, header, body, width);
  const xs = widths.map((_, i) => left + widths.slice(0, i).reduce((a, b) => a + b, 0));
  const tableWidth = widths.reduce((a, b) => a + b, 0);
  let y = top;

  const drawHeader = () => {
    doc.font(FONT.bold).fontSize(FONT.size);
    const h = Math.max(...header.map((s, i) => cellHeight(doc, s, widths[i]!))) + PAD.y * 2;
    doc.rect(left, y, tableWidth, h).fill(COLOR.headFill);
    doc.fillColor(COLOR.text);
    header.forEach((s, i) => doc.text(s, xs[i]! + PAD.x, y + PAD.y, { width: widths[i]! - PAD.x * 2, align: numeric[i] ? 'right' : 'left' }));
    y += h;
    doc.moveTo(left, y).lineTo(left + tableWidth, y).lineWidth(0.8).strokeColor(COLOR.accent).stroke();
  };

  drawHeader();
  body.forEach((row, r) => {
    doc.font(FONT.regular).fontSize(FONT.size);
    const h = Math.max(...row.map((s, i) => cellHeight(doc, s, widths[i]!))) + PAD.y * 2;
    if (y + h > bottom()) {
      doc.addPage();
      y = PAGE.margin;
      drawHeader();
      doc.font(FONT.regular).fontSize(FONT.size);
    }
    if (r % 2 === 1) doc.rect(left, y, tableWidth, h).fill(COLOR.zebra);
    doc.fillColor(COLOR.text);
    row.forEach((s, i) =>
      doc.text(s, xs[i]! + PAD.x, y + PAD.y, { width: widths[i]! - PAD.x * 2, height: h - PAD.y * 2, ellipsis: true, align: numeric[i] ? 'right' : 'left' }),
    );
    y += h;
    doc.moveTo(left, y).lineTo(left + tableWidth, y).lineWidth(0.4).strokeColor(COLOR.line).stroke();
  });
  return y;
}

/* Many columns: one block per record, its label and value pairs two to a line. */
function drawRecords(doc: Doc, header: string[], body: string[][], left: number, width: number, top: number, bottom: () => number): number {
  const gap = 18;
  const half = (width - gap) / 2;
  const labelW = Math.min(150, half * 0.38);
  const valueW = half - labelW;
  let y = top;

  body.forEach((row, r) => {
    const title = `${r + 1}. ${row[0] || '-'}`;
    const pairs = header.slice(1).map((label, i) => [label, row[i + 1] ?? ''] as const);
    const lines: (readonly [string, string])[][] = [];
    for (let i = 0; i < pairs.length; i += 2) lines.push(pairs.slice(i, i + 2));
    const lineHeight = (line: (readonly [string, string])[]) => {
      doc.font(FONT.regular).fontSize(FONT.size);
      return Math.max(...line.map(([label, value]) => Math.max(cellHeight(doc, label, labelW), cellHeight(doc, value || '-', valueW)))) + 2;
    };
    const titleHeight = 14;
    /* Start a record on a new page when its title and first line would not fit. */
    if (y + titleHeight + (lines[0] ? lineHeight(lines[0]) : 0) > bottom()) {
      doc.addPage();
      y = PAGE.margin;
    }
    doc.font(FONT.bold).fontSize(9).fillColor(COLOR.accent).text(title, left, y, { width, lineBreak: false, ellipsis: true });
    y += titleHeight;
    for (const line of lines) {
      const h = lineHeight(line);
      if (y + h > bottom()) {
        doc.addPage();
        y = PAGE.margin;
        doc.font(FONT.bold).fontSize(9).fillColor(COLOR.accent).text(`${title} (continued)`, left, y, { width, lineBreak: false, ellipsis: true });
        y += titleHeight;
      }
      line.forEach(([label, value], i) => {
        const x = left + i * (half + gap);
        doc.font(FONT.bold).fontSize(FONT.size).fillColor(COLOR.muted).text(label, x + PAD.x, y, { width: labelW - PAD.x * 2, height: h, ellipsis: true });
        doc.font(FONT.regular).fontSize(FONT.size).fillColor(value ? COLOR.text : COLOR.muted).text(value || '-', x + labelW, y, { width: valueW - PAD.x, height: h, ellipsis: true });
      });
      y += h;
    }
    y += 4;
    doc.moveTo(left, y).lineTo(left + width, y).lineWidth(0.4).strokeColor(COLOR.line).stroke();
    y += 8;
  });
  return y;
}
