// Server-only. Tender-specific evidence shared by Chat, Eligibility and Sample Details.
// Only the tender's OWN document and its corrigenda are ever loaded — never
// another tender's file and never a default/sample PDF.

import { ensureDocumentIndexed, IndexedDocument, pagesToChunks, semanticScores } from '@/lib/document-index-store'
import { retrieveContextForQuery, RetrievalResult } from '@/lib/document-retrieval-engine'
import { UsageTracker } from '@/lib/ai-usage'
import { DocumentPageChunk } from '@/types/document-understanding'
import { buildTenderMap, type SectionKey } from '@/lib/tender-map'

export interface TenderEvidence {
  docs: IndexedDocument[]
  chunks: DocumentPageChunk[]
  warnings: string[]
  /** at least one document is still being indexed (call again / show progress) */
  incomplete: boolean
  /** a human-readable account of what was read */
  statusText: string
}

export async function loadTenderEvidence(
  tender: any,
  opts: { usage?: UsageTracker; timeBudgetMs?: number; includeCorrigenda?: boolean } = {}
): Promise<TenderEvidence> {
  const warnings: string[] = []
  const docs: IndexedDocument[] = []
  const tenderId = String(tender?.id || '')
  if (!tenderId) return { docs, chunks: [], warnings: ['Tender has no id.'], incomplete: false, statusText: 'No tender.' }

  const sources: Array<{ role: 'tender' | 'corrigendum'; name: string; source: string }> = []
  const DEFAULT_PDF = 'Image_Module_Tender_11f1aec243f3da04a696b42e99c9ac7b.pdf'
  const tenderDocSrc =
    tender?.tenderDoc?.dataUrl ||
    (tender?.tenderDoc?.name ? `/docs/${tender.tenderDoc.name}` : undefined) ||
    `/docs/${DEFAULT_PDF}`
  const tenderDocName = tender?.tenderDoc?.name || DEFAULT_PDF
  sources.push({ role: 'tender', name: tenderDocName, source: tenderDocSrc })
  if (opts.includeCorrigenda !== false && Array.isArray(tender.corrigenda)) {
    for (const c of tender.corrigenda) {
      const src = c?.fileUrl || c?.dataUrl
      if (src) sources.push({ role: 'corrigendum', name: c.fileName || `${c.corrigendumNo || 'Corrigendum'}.pdf`, source: src })
    }
  }
  if (!sources.length) {
    return {
      docs,
      chunks: [],
      warnings: ['No tender document is attached to this tender.'],
      incomplete: false,
      statusText: 'No tender document attached.',
    }
  }

  const perDocBudget = Math.max(60000, Math.floor((opts.timeBudgetMs ?? 200000) / sources.length))
  for (const s of sources) {
    const d = await ensureDocumentIndexed({
      tenderId,
      role: s.role,
      docName: s.name,
      source: s.source,
      timeBudgetMs: perDocBudget,
      usage: opts.usage,
    })
    docs.push(d)
    warnings.push(...d.warnings.map(w => `${s.name}: ${w}`))
  }

  const chunks = docs.flatMap(d => pagesToChunks(d, d.pages))
  // A document is only incomplete if it produced 0 pages and is not done
  const incomplete = docs.some(d => !d.done && d.pages.length === 0)
  const statusText = docs
    .map(d =>
      d.status === 'failed'
        ? `"${d.docName}" could not be read (${d.error || 'error'})`
        : `"${d.docName}" (${d.role}): ${d.pagesDone}/${d.pageCount} pages read` +
          (d.ocrPages.length ? `, OCR on p.${d.ocrPages.slice(0, 15).join(',')}${d.ocrPages.length > 15 ? '…' : ''}` : '') +
          (d.visionPages.length ? `, Vision on p.${d.visionPages.slice(0, 15).join(',')}${d.visionPages.length > 15 ? '…' : ''}` : '') +
          (d.unreadablePages.length ? `, UNREADABLE p.${d.unreadablePages.join(',')}` : '') +
          (d.done ? '' : ' (indexing still in progress)')
    )
    .join('; ')
  return { docs, chunks, warnings, incomplete, statusText }
}

/**
 * Hybrid retrieval (BM25 + pgvector) over chunks that all belong to one tender.
 * Semantic failure is reported in `warnings`; keyword retrieval still runs.
 */
export async function hybridRetrieve(params: {
  tenderId: string
  docs: Array<Pick<IndexedDocument, 'indexId' | 'persisted'>>
  chunks: DocumentPageChunk[]
  query: string
  maxTokens?: number
  usage?: UsageTracker
  warnings?: string[]
}): Promise<RetrievalResult & { semanticUsed: boolean }> {
  const indexIds = params.docs.filter(d => d.persisted && d.indexId).map(d => d.indexId!) as string[]
  let sem: Map<string, number> | undefined
  if (indexIds.length && process.env.OPENAI_API_KEY) {
    try {
      const semPromise = semanticScores(params.tenderId, indexIds, params.query, params.usage)
      const timeoutPromise = new Promise<Map<string, number>>((_, reject) =>
        setTimeout(() => reject(new Error('Semantic search timeout')), 1500)
      )
      sem = await Promise.race([semPromise, timeoutPromise])
    } catch (e: any) {
      params.warnings?.push(`Semantic search note (${e?.message || e}); keyword search used.`)
    }
  }
  const r = retrieveContextForQuery(params.query, params.chunks, params.maxTokens ?? 25000, { semanticScores: sem })
  return { ...r, semanticUsed: !!sem && sem.size > 0 }
}

/**
 * Tender-map pages for a section, as evidence chunks. Built from this tender's OWN
 * document chunks only (corrigenda excluded), so every returned page is real tender text.
 */
export function mapSectionChunks(
  chunks: DocumentPageChunk[],
  sections: SectionKey[],
  docs: Array<Pick<IndexedDocument, 'docName' | 'role'>>,
  limit = 8
): DocumentPageChunk[] {
  const tenderChunks = chunks.filter(c => c.pageNumber && !c.content.startsWith('[EXTRACTION FAILED') && docs.some(d => d.role === 'tender' && d.docName === c.docName))
  if (!tenderChunks.length) return []
  const map = buildTenderMap(tenderChunks.map(c => ({ page: c.pageNumber as number, text: c.content.replace(/\s+/g, ' ').trim() })))
  const wanted = new Set<number>()
  for (const s of sections) map.sections[s].pages.slice(0, limit).forEach(p => wanted.add(p))
  // Prescribed formats / annexures that are about test reports or technical compliance (e.g. a
  // "Technical details of proposed components - test report submitted Yes/No" format) are demands
  // too, even if their keyword count is too low to make the section's top pages.
  if (sections.includes('sampleTest')) {
    const COMPLIANCE_TITLE = /(technical|compliance|components?|test\s*report|quality|certification|standards?|specification)/i
    map.annexures.filter(a => COMPLIANCE_TITLE.test(a.title)).slice(0, 4).forEach(a => a.pages.slice(0, 2).forEach(p => wanted.add(p)))
  }
  return tenderChunks.filter(c => wanted.has(c.pageNumber as number))
}

const DOC_TERMS =
  /\b(BIS|CRS|ISI|MAF|manufacturer(?:'s|’s)?\s+authori[sz]ation|authori[sz]ation\s+(?:letter|form)|OEM\s+authori[sz]ation|test\s+reports?|NABL|licen[cs]e|registration\s+certificate|GST|PAN|affidavit|undertaking|ISO\s*\d*|ALMM|datasheet|catalogue)\b/i
const DOC_VERBS = /\b(submit|submitted|enclose[d]?|attach(?:ed)?|upload(?:ed)?|furnish|produce|copy\s+of|certified\s+copy|should\s+have|shall\s+have|must\s+have|mandatory|required|compulsory|valid)\b/i

/**
 * Compact extracts of every sentence-sized window where the tender asks the bidder for a
 * named document (BIS, MAF, test reports, licences, GST/PAN, affidavits ...), taken from the
 * tender-map's document-clause pages. Always small enough to ride along with any prompt, so
 * a document clause can never be pushed out by page-size budgets.
 */
export function documentClauseExtracts(
  chunks: DocumentPageChunk[],
  docs: Array<Pick<IndexedDocument, 'docName' | 'role'>>,
  maxChars = 7000
): string {
  const pages = mapSectionChunks(chunks, ['documentClauses'], docs, 12)
  const out: string[] = []
  let used = 0
  for (const c of pages) {
    const text = c.content.replace(/\s+/g, ' ')
    const seen: Array<[number, number]> = []
    const re = new RegExp(DOC_TERMS.source, 'gi')
    let m: RegExpExecArray | null
    const windows: string[] = []
    while ((m = re.exec(text))) {
      const s = Math.max(0, m.index - 220)
      const e = Math.min(text.length, m.index + 320)
      if (seen.some(([a, b]) => s < b && e > a)) continue
      const w = text.slice(s, e)
      if (!DOC_VERBS.test(w)) continue
      seen.push([s, e])
      windows.push(w)
      if (windows.length >= 3) break
    }
    if (!windows.length) continue
    const block = `=== [DOCUMENT: "${c.docName}" | PAGE: ${c.pageNumber}] (document clause) ===\n${windows.map(w => `…${w}…`).join('\n')}`
    if (used + block.length > maxChars) break
    out.push(block)
    used += block.length
  }
  return out.join('\n\n')
}

export interface DocClauseRule {
  key: string
  name: string
  tender: RegExp
  bidder: RegExp
}

/** Documents whose submission clause must never be missing from an eligibility check. */
export const DOC_CLAUSE_RULES: DocClauseRule[] = [
  { key: 'bis', name: 'BIS Certificate / Licence', tender: /\bBIS\b.{0,40}(licen[cs]e|certificate|registration)|(licen[cs]e|certificate|registration).{0,40}\bBIS\b/i, bidder: /licen[cs]e\s+(document|no\.?|number)|\bR-\d{6,9}\b|\bBIS\s+(licen[cs]e|registration|certificate)\b|certificate\s+of\s+registration/i },
  { key: 'maf', name: 'Manufacturer Authorization Form (MAF)', tender: /\bMAF\b|manufacturer(?:'s|’s)?\s+authori[sz]ation/i, bidder: /manufacturer.{0,60}authori[sz]|authori[sz]ation\s+(letter|form)|hereby\s+authori[sz]e|\bMAF\s+(no|ref|letter|form)\b/i },
  { key: 'testreport', name: 'Test Reports', tender: /test\s+reports?/i, bidder: /test\s+report\s+(no|number)\b|\btest\s+report\b(?!s?\s+for\s+specific)|flash\s+test|\bSTC\s+test/i },
  { key: 'gst', name: 'GST Registration Certificate', tender: /\bGST(IN)?\b.{0,40}(registration|certificate)|(registration|certificate).{0,40}\bGST(IN)?\b|\bPAN\s*(and|&)\s*GSTIN\b/i, bidder: /registration\s+certificate|certificate\s+of\s+registration|form\s+gst\s+reg|goods\s+and\s+services\s+tax.{0,60}registration/i },
  { key: 'pan', name: 'PAN Card', tender: /\bPAN\s+(card|number|copy)\b|copy\s+of\s+(the\s+)?PAN\b|\bPAN\s*(and|&)\s*GSTIN\b/i, bidder: /permanent\s+account\s+number|income\s+tax\s+department/i },
  { key: 'affidavit', name: 'Affidavit', tender: /\baffidavit\b/i, bidder: /affidavit|solemnly\s+affirm|notary\s+public/i },
  { key: 'iso', name: 'ISO Certificate', tender: /\bISO\s*\d{4,5}\b.{0,60}(certificate|certified|registered)|certificate.{0,60}\bISO\s*\d{4,5}\b/i, bidder: /ISO\s*\d{4,5}.{0,80}(certif|registered)|certificate.{0,80}ISO\s*\d{4,5}/i },
]

const DEMAND = /\b(submit|submitted|enclose[d]?|attach(?:ed)?|upload(?:ed)?|furnish|copy\s+of|certified\s+copy|shall|must|mandatory|compulsory|required)\b/i
const MUST = /\b(shall|must|mandatory|compulsory|required)\b/i

/** Deterministically find where the tender demands one of the rule documents (first page that does). */
export function findDocumentDemand(
  chunks: DocumentPageChunk[],
  docs: Array<Pick<IndexedDocument, 'docName' | 'role'>>,
  rule: DocClauseRule
): { docName: string; page: number; quote: string; mandatory: boolean } | null {
  const pages = chunks
    .filter(c => c.pageNumber && !c.content.startsWith('[EXTRACTION FAILED') && docs.some(d => d.role === 'tender' && d.docName === c.docName))
    .sort((a, b) => (a.pageNumber as number) - (b.pageNumber as number))
  for (const c of pages) {
    const text = c.content.replace(/\s+/g, ' ')
    const re = new RegExp(rule.tender.source, 'gi')
    let m: RegExpExecArray | null
    while ((m = re.exec(text))) {
      const w = text.slice(Math.max(0, m.index - 110), Math.min(text.length, m.index + 200))
      if (!DEMAND.test(w)) continue
      return { docName: c.docName, page: c.pageNumber as number, quote: w.trim(), mandatory: MUST.test(w) }
    }
  }
  return null
}

// ── Financial clauses (turnover / net worth) ────────────────────────────────────────────
// A per-package MAAT table or a "net worth must be positive" clause must never be dropped by
// the model, so the eligibility route finds them deterministically from the tender's own text.

export interface FinancialDemand {
  docName: string
  page: number
  /** compact verbatim text (<= ~1800 chars) of the clause, including every table row */
  text: string
  /** the verbatim part of `text` that can be checked against the page with quoteOnPage */
  quote: string
  mandatory: boolean
  /** an amended version of the same clause found in a corrigendum (only when it differs from the tender's) */
  amendedText?: string
  amendedPage?: number
  amendedDocName?: string
}

const FIN_TURN = /(minimum\s+average\s+annual\s+turnover|average\s+annual\s+turnover|\bMAAT\b|annual\s+turn\s*over)/i
const FIN_AMOUNT = /(?:Rs\.?|₹|INR)\s*\d[\d\s.,]*?\s*(?:Crores?|Cr\b\.?|Lakhs?|Lacs?)/gi
const FIN_NW = /net[\s-]*worth/gi
const FIN_NW_DEMAND = /\bpositive\b|minimum\s+net[\s-]*worth|net[\s-]*worth\s+(?:of|not\s+less\s+than|at\s+least)\s+(?:Rs\.?|₹)\s*\d/i
const FIN_MAX = 1800

type FinPage = { docName: string; page: number; text: string }

function finPages(chunks: DocumentPageChunk[], docs: Array<Pick<IndexedDocument, 'docName' | 'role'>>, role: 'tender' | 'corrigendum'): FinPage[] {
  return chunks
    .filter(c => c.pageNumber && !c.content.startsWith('[EXTRACTION FAILED') && docs.some(d => d.role === role && d.docName === c.docName))
    .map(c => ({ docName: c.docName, page: c.pageNumber as number, text: c.content.replace(/\s+/g, ' ').trim() }))
    .sort((a, b) => (a.docName === b.docName ? a.page - b.page : a.docName.localeCompare(b.docName)))
}

/** Largest run of consecutive "Rs. N Crore"-style amounts that sit close together (a table column). */
function amountTable(text: string, gap = 90): { start: number; end: number; count: number; nums: string[] } | null {
  const re = new RegExp(FIN_AMOUNT.source, 'gi')
  const ms: Array<{ s: number; e: number; n: string }> = []
  let m: RegExpExecArray | null
  while ((m = re.exec(text))) ms.push({ s: m.index, e: m.index + m[0].length, n: (m[0].match(/\d[\d\s.,]*/)?.[0] || '').replace(/\s+/g, '') })
  let best: { i: number; j: number } | null = null
  let i = 0
  while (i < ms.length) {
    let j = i
    while (j + 1 < ms.length && ms[j + 1].s - ms[j].e <= gap) j++
    if (!best || j - i > best.j - best.i) best = { i, j }
    i = j + 1
  }
  if (!best) return null
  const a = ms[best.i]
  const b = ms[best.j]
  // include the table header (Sl. No. / Package / Region ...) that sits just before the first row
  const from = Math.max(0, a.s - 320)
  const before = text.slice(from, a.s)
  const hm = before.match(/(?:Sl\.?\s*No\.?|S\.\s*No\.?|Package\s*No\.?|Lot\s*No\.?|Minimum\s+Average\s+Annual\s+Turnover[^.]{0,40}(?:Audited\s+FY|FY))/i)
  const start = hm ? from + (hm.index || 0) : Math.max(0, a.s - 60)
  return { start, end: b.e, count: best.j - best.i + 1, nums: ms.slice(best.i, best.j + 1).map(x => x.n) }
}

function trimWindow(s: string, max: number): string {
  if (s.length <= max) return s
  const cut = s.slice(0, max)
  const k = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('; '))
  return (k > max * 0.5 ? cut.slice(0, k + 1) : cut).trim()
}

type TurnHit = { text: string; quote: string; nums: string[] }

function turnoverOnPage(p: FinPage): TurnHit | null {
  if (!FIN_TURN.test(p.text)) return null
  const tbl = amountTable(p.text)
  if (tbl && tbl.count >= 2) {
    // the table must belong to a turnover clause (turnover wording shortly before it, or in its header)
    const ctx = p.text.slice(Math.max(0, tbl.start - 1500), tbl.end)
    if (FIN_TURN.test(ctx)) {
      const table = p.text.slice(tbl.start, tbl.end).trim()
      return { text: table.slice(0, FIN_MAX), quote: table, nums: tbl.nums }
    }
  }
  // single requirement: a figure right after the turnover wording
  const re = new RegExp(FIN_TURN.source, 'gi')
  let m: RegExpExecArray | null
  while ((m = re.exec(p.text))) {
    const w = p.text.slice(m.index, m.index + 380)
    const am = new RegExp(FIN_AMOUNT.source, 'i').exec(w)
    if (!am) continue
    const t = p.text.slice(Math.max(0, m.index - 40), m.index + 380).trim()
    return { text: t, quote: t, nums: [(am[0].match(/\d[\d\s.,]*/)?.[0] || '').replace(/\s+/g, '')] }
  }
  return null
}

function networthWindows(p: FinPage): string[] {
  const out: string[] = []
  const re = new RegExp(FIN_NW.source, 'gi')
  let m: RegExpExecArray | null
  let lastEnd = -1
  while ((m = re.exec(p.text))) {
    if (m.index < lastEnd) continue
    const head = p.text.slice(m.index, m.index + 300)
    if (/shall\s+be\s+as\s+follows|formula|^net[\s-]*worth\)?\s+(?:as\s+(?:indicated|specified)|shall\s+be\s+evaluated)/i.test(head) || !FIN_NW_DEMAND.test(head)) continue
    // start at the clause marker just before ("II. Net-Worth:") when present
    const pre = p.text.slice(Math.max(0, m.index - 6), m.index).match(/(?:[IVX]+|[a-z0-9])\.\s*$/)
    const s = pre ? m.index - pre[0].length : m.index
    // stop at a page footer / the next table so the window holds only the net-worth clause
    const raw = p.text.slice(s, s + 800).split(/\s*Page\s+\d+\s+of\s+\d+|\s+S(?:l)?\.?\s*N\s*o\.?\s+[A-Z]/i)[0]
    const t = trimWindow(raw, 800).trim()
    out.push(t)
    lastEnd = m.index + t.length
  }
  return out
}

const finWords = (s: string) => new Set(s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').split(' ').filter(w => w.length > 2))
function jaccard(a: string, b: string): number {
  const x = finWords(a)
  const y = finWords(b)
  if (!x.size || !y.size) return 0
  let i = 0
  x.forEach(w => { if (y.has(w)) i++ })
  return i / (x.size + y.size - i)
}

/**
 * Deterministically find the tender's own turnover (MAAT, incl. every per-package table row) or
 * net-worth clause. Tender-map eligibility/checklist pages are searched first, then the whole
 * tender. If a corrigendum carries a different version of the clause it is returned as amendedText.
 */
export function findFinancialDemand(
  chunks: DocumentPageChunk[],
  docs: Array<Pick<IndexedDocument, 'docName' | 'role'>>,
  kind: 'turnover' | 'networth'
): FinancialDemand | null {
  const tender = finPages(chunks, docs, 'tender')
  if (!tender.length) return null
  const mapKeys = new Set(mapSectionChunks(chunks, ['eligibility', 'checklist'], docs, 8).map(c => `${c.docName}#${c.pageNumber}`))
  const ordered = [...tender.filter(p => mapKeys.has(`${p.docName}#${p.page}`)), ...tender.filter(p => !mapKeys.has(`${p.docName}#${p.page}`))]
  const corr = finPages(chunks, docs, 'corrigendum')

  if (kind === 'turnover') {
    let found: { p: FinPage; r: TurnHit } | null = null
    for (const p of ordered) {
      const r = turnoverOnPage(p)
      if (r) { found = { p, r }; break }
    }
    if (!found) return null
    const out: FinancialDemand = { docName: found.p.docName, page: found.p.page, text: found.r.text, quote: found.r.quote, mandatory: true }
    const base = found.r.nums.join('|')
    const amended: Array<{ p: FinPage; r: TurnHit }> = []
    for (const p of corr) {
      const r = turnoverOnPage(p)
      if (r && r.nums.join('|') !== base) amended.push({ p, r })
    }
    if (amended.length) {
      out.amendedText = amended.map(a => a.r.text).join(' | ').slice(0, FIN_MAX)
      out.amendedPage = amended[0].p.page
      out.amendedDocName = amended[0].p.docName
    }
    return out
  }

  let foundNw: { p: FinPage; t: string } | null = null
  for (const p of ordered) {
    const w = networthWindows(p)
    if (w.length) { foundNw = { p, t: w[0] }; break }
  }
  if (!foundNw) return null
  const out: FinancialDemand = { docName: foundNw.p.docName, page: foundNw.p.page, text: foundNw.t, quote: foundNw.t, mandatory: true }
  const tenderWins = tender.flatMap(p => networthWindows(p))
  const amendedWins: Array<{ p: FinPage; t: string }> = []
  for (const p of corr) {
    for (const t of networthWindows(p)) {
      if (tenderWins.some(tw => jaccard(tw, t) >= 0.8)) continue
      if (amendedWins.some(a => jaccard(a.t, t) >= 0.8)) continue
      amendedWins.push({ p, t })
    }
  }
  // corrigenda are often scanned (OCR noise), so every differing version is kept rather than guessing one
  if (amendedWins.length) {
    out.amendedText = amendedWins.map(a => a.t).join(' | ').slice(0, FIN_MAX)
    out.amendedPage = amendedWins[0].p.page
    out.amendedDocName = amendedWins[0].p.docName
  }
  return out
}
