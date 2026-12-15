import { toPdf, type PdfTable } from './pdf';
import { toCsv, toXlsx } from './xlsx';

/* The file formats a table is downloaded in: Excel, PDF or CSV. */
export const FILE_FORMATS = {
  XLSX: { extension: 'xlsx', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
  PDF: { extension: 'pdf', mime: 'application/pdf' },
  CSV: { extension: 'csv', mime: 'text/csv' },
} as const;
export type FileFormat = keyof typeof FILE_FORMATS;
export const FILE_FORMAT_KEYS = ['XLSX', 'PDF', 'CSV'] as const;

/* One table as a file. The title, the lines about it and the footer appear in the PDF only. */
export function tableFile(format: FileFormat, t: PdfTable & { sheet?: string }): Promise<Buffer> {
  if (format === 'CSV') return Promise.resolve(toCsv(t.header, t.body));
  if (format === 'PDF') return toPdf(t);
  return toXlsx(t.header, t.body, t.sheet, t.numeric);
}
