// Server-only. "Tender map": ONE pass over the whole tender text that records which pages
// belong to which section, plus an index of the annexures / prescribed formats.
// Every section (eligibility, EMD/fee, checklist, sample/test, technical spec, formats)
// can then read the right pages instead of re-guessing with its own keywords.
// Deterministic (no model call): fast, free and every entry points to a real page.
import type { PageText } from '@/lib/tender-validation-agent'

export type SectionKey = 'eligibility' | 'emdFee' | 'checklist' | 'sampleTest' | 'technicalSpec' | 'datesSubmission' | 'paymentTerms' | 'documentClauses'

// "Annexure-03", "Annexure K", "Format-7", "Schedule B", "Appendix-2", "Proforma 4"
// Ids may be numbers, roman numerals ("Annexure - IV") or letters; pdf.js often turns the dash into U+FFFD.
const LABEL_RE = /\b(annexure|annex|format|schedule|appendix|proforma|pro-forma)[\s\-–—:._�]*(?:no\.?\s*)?(\d{1,2}|[IVXivx]{1,4}|[A-Za-z])(?![A-Za-z0-9])/i

export interface AnnexureEntry {
  label: string // e.g. "Annexure-03", "Format-07", "Annexure-K"
  key: string // normalised lookup key, e.g. "annexure-k", "format-7"
  number: number // numeric id, 0 for lettered ones
  title: string
  page: number
  pages: number[] // the format may run over consecutive pages
}

export interface TenderMap {
  pageCount: number
  readablePages: number
  scanned: boolean
  sections: Record<SectionKey, { pages: number[]; hits: number }>
  annexures: AnnexureEntry[]
}

const SECTION_KEYWORDS: Record<SectionKey, string[]> = {
  eligibility: ['eligibility', 'eligible bidder', 'turnover', 'net worth', 'similar work', 'experience', 'licence', 'license', 'registration', 'debarred', 'blacklist', 'qualification'],
  emdFee: ['earnest money', 'emd', 'bid document fee', 'tender fee', 'neft', 'rtgs', 'transaction', 'bank guarantee'],
  checklist: ['check list', 'checklist', 'documents to be uploaded', 'documents to be submitted', 'documents required', 'envelope', 'scanned copy', 'cover-1', 'cover 1', 'covering letter', 'power of attorney', 'techno-commercial', 'techno commercial', 'technical bid', 'to be submitted', 'prescribed format', 'documentary evidence'],
  sampleTest: ['test report', 'type test', 'nabl', 'sample', 'bis', 'iso', 'manufacturer authori', 'maf', 'oem'],
  technicalSpec: ['technical specification', 'specification of', 'as per is', 'iec', 'make', 'gauge', 'mm', 'rating'],
  datesSubmission: ['last date', 'due date', 'pre-bid', 'opening of', 'submission of bid', 'validity of bid'],
  documentClauses: ['bis licen', 'valid bis', 'test report', 'manufacturer authori', 'maf', 'authori', 'copy of', 'certified copy', 'gst', 'pan card', 'affidavit', 'undertaking', 'shall submit', 'to be submitted', 'must submit', 'enclose', 'attached', 'nabl', 'almm', 'licence', 'license'],
  paymentTerms: ['payment terms', 'payment shall', 'advance', 'security deposit', 'performance guarantee', 'liquidated damage', 'warranty'],
}

const count = (text: string, k: string) => {
  let n = 0
  let i = text.indexOf(k)
  while (i !== -1 && n < 8) {
    n++
    i = text.indexOf(k, i + k.length)
  }
  return n
}

/** Page text is often flattened to one line: keep the leading heading only. */
function cleanTitle(raw: string): string {
  let t = raw.split(/\s*[\(\[]|\s{2,}|\s+SN\s|\s\d+[.)]\s|\s*(?:Page|Sl\.?)\s/)[0].trim()
  const words = t.split(/\s+/)
  // an ALL-CAPS heading followed by normal text: keep only the caps run
  let i = 0
  while (i < words.length && (words[i] === words[i].toUpperCase() || /^(of|and|for|the|to|in)$/i.test(words[i]))) i++
  if (i >= 2 && i < words.length) t = words.slice(0, i).join(' ')
  return t.slice(0, 70)
}

export function buildTenderMap(pages: PageText[]): TenderMap {
  const readable = pages.filter(p => p.text.length > 30)
  const sections = {} as TenderMap['sections']
  for (const key of Object.keys(SECTION_KEYWORDS) as SectionKey[]) {
    const scored = readable
      .map(p => {
        const t = p.text.toLowerCase()
        const hits = SECTION_KEYWORDS[key].reduce((n, k) => n + count(t, k), 0)
        return { page: p.page, hits }
      })
      .filter(s => s.hits >= 3)
      .sort((a, b) => b.hits - a.hits)
      .slice(0, key === 'documentClauses' ? 14 : 8)
    sections[key] = { pages: scored.map(s => s.page).sort((a, b) => a - b), hits: scored.reduce((n, s) => n + s.hits, 0) }
  }

  // Annexure / Format / Schedule index: a page "opens" one when its label sits at the top of the page text.
  // Tenders number them 1,2,3 or A,B,C and call them Annexure, Format, Schedule, Appendix, Proforma...
  const found = new Map<string, AnnexureEntry>()
  for (const p of readable) {
    const low = p.text.toLowerCase()
    if ((low.match(/annexure|format-|format \d/g) || []).length > 6) continue // table of contents / list page
    const head = p.text.slice(0, 300)
    // first VALID label in the head ("SECTION-5 ANNEXURES, FORMS  ANNEXURE – I" must skip the plural "ANNEXURES")
    const headRe = new RegExp(LABEL_RE.source, 'gi')
    let m: RegExpExecArray | null = null
    let hm: RegExpExecArray | null
    while ((hm = headRe.exec(head))) {
      const hid = hm[2]
      if (!/^\d+$/.test(hid) && hid !== hid.toUpperCase()) continue // lowercase letters/numerals are ordinary prose ("format a ...")
      // a letter id must be separated from the keyword ("ANNEXURE-K", "Annexure K"), else it is just a plural ("FORMATS", "ANNEXURES")
      if (/^[A-Za-z]$/.test(hid) && hm[0].length === hm[1].length + 1) continue
      m = hm
      break
    }
    if (!m) continue
    const kind = m[1].toLowerCase().replace(/^pro-?forma$/, 'proforma').replace(/^annex$/, 'annexure')
    const id = m[2]
    const isNum = /^\d+$/.test(id)
    const norm = isNum ? String(Number(id)) : id.toUpperCase()
    const key = `${kind}-${norm}`
    if (found.has(key)) {
      found.get(key)!.pages.push(p.page)
      continue
    }
    // Title: rest of the label's line, else the next non-empty line.
    const rest = head.slice(m.index + m[0].length).split('\n').map(s => s.replace(/^[\s:\-–.]+/, '').trim())
    const title = rest.map(cleanTitle).find(s => s.length >= 3) || ''
    const label = `${kind[0].toUpperCase()}${kind.slice(1)}-${isNum ? norm.padStart(2, '0') : norm}`
    found.set(key, { label, key, number: isNum ? Number(norm) : 0, title, page: p.page, pages: [p.page] })
  }

  return {
    pageCount: pages.length,
    readablePages: readable.length,
    scanned: readable.length === 0,
    sections,
    annexures: [...found.values()].sort((a, b) => a.page - b.page),
  }
}

/** Pages for an annexure/format named in free text ("Annexure-03", "Annexure K", "Format-7"), if the map knows it. */
export function annexurePages(map: TenderMap, text: string): number[] {
  const re = new RegExp(LABEL_RE.source, 'gi')
  let m: RegExpExecArray | null
  while ((m = re.exec(text))) {
    const kind = m[1].toLowerCase().replace(/^pro-?forma$/, 'proforma').replace(/^annex$/, 'annexure')
    const id = /^\d+$/.test(m[2]) ? String(Number(m[2])) : m[2].toUpperCase()
    if (!/^\d+$/.test(m[2]) && m[2] !== m[2].toUpperCase()) continue
    const hit = map.annexures.find(a => a.key === `${kind}-${id}`)
    if (hit) return hit.pages
  }
  return []
}
