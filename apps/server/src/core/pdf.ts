import { getDocumentProxy } from 'unpdf';

export class PermanentError extends Error {
  readonly permanent = true;
}

/**
 * PDF -> plain text, one line per visual line (items grouped by baseline y).
 * Deterministic for a given file, and stored per version so evidence offsets
 * for version N stay valid forever.
 */
export async function pdfToText(bytes: Uint8Array): Promise<string> {
  let pdf;
  try {
    pdf = await getDocumentProxy(new Uint8Array(bytes));
  } catch (e) {
    throw new PermanentError(`could not parse PDF: ${(e as Error).message}`);
  }
  const pages: string[] = [];
  for (let p = 1; p <= pdf.numPages; p++) {
    const page = await pdf.getPage(p);
    const content = await page.getTextContent();
    const lines: string[] = [];
    let current = '';
    let lastY: number | null = null;
    for (const item of content.items as Array<{ str?: string; transform?: number[]; hasEOL?: boolean }>) {
      if (typeof item.str !== 'string') continue;
      const y: number | null = item.transform?.[5] ?? lastY;
      if (lastY != null && y != null && Math.abs(y - lastY) > 1) {
        lines.push(current);
        current = '';
      }
      current += item.str;
      if (y != null) lastY = y;
      if (item.hasEOL) {
        lines.push(current);
        current = '';
        lastY = null;
      }
    }
    if (current) lines.push(current);
    pages.push(lines.map((l) => l.replace(/\s+$/, '')).join('\n'));
  }
  const text = pages.join('\n\f\n').replace(/\n{3,}/g, '\n\n').trim();
  if (!text) throw new PermanentError('no extractable text in PDF (scanned image? OCR is not supported)');
  return text;
}
