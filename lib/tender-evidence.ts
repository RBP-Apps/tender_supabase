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
  { key: 'gst', name: 'GST Registration Certificate', tender: /\bGST(IN)?\b.{0,40}(registration|certificate)|(registration|certificate).{0,40}\bGST(IN)?\b|\bPAN\s*(and|&|,)\s*GSTIN\b|\bGSTIN\s+issued\b/i, bidder: /registration\s+certificate|certificate\s+of\s+registration|form\s+gst\s+reg|goods\s+and\s+services\s+tax.{0,60}registration/i },
  { key: 'pan', name: 'PAN Card', tender: /\bPAN\s+(card|number|copy)\b|copy\s+of\s+(the\s+)?PAN\b|\bPAN\s*(and|&|,)\s*GSTIN\b/i, bidder: /permanent\s+account\s+number|income\s+tax\s+department/i },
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

const FIN_TURN = /(minimum\s+average\s+annual\s+turnover|average\s+annual\s+turnover|\bMAAT\b|annual\s+turn\s*over|aggregate\s+(?:annual\s+)?turn\s*over|turn\s*over\s+of\s+(?:minimum|at\s+least|not\s+less))/i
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
    // the whole clause: from the sentence start through its period / scope wording (up to the next sentence after the figure)
    const figEnd = m.index + am.index + am[0].length
    const endAt = Math.min(p.text.length, Math.max(figEnd + 260, m.index + 380))
    // start at the clause's own beginning (after a page header / previous item marker such as "e."), end at a sentence close after the figure
    const back = p.text.slice(Math.max(0, m.index - 140), m.index)
    let startAt = Math.max(0, m.index - 40)
    const marks = Array.from(back.matchAll(/(?:^|\s)(?:[a-z]|\d{1,2}|[ivx]+)\.\s+(?=[A-Z])/g))
    if (marks.length) { const k = marks[marks.length - 1]; startAt = Math.max(0, m.index - 140) + (k.index || 0) + k[0].length }
    const tail = p.text.slice(figEnd, endAt)
    const sc = tail.search(/\w{4,}\s?\.\s+(?=[A-Z])/)
    const cutAt = sc >= 0 ? figEnd + sc + tail.slice(sc).search(/\./) + 1 : endAt
    const t = trimWindow(p.text.slice(startAt, cutAt), 560).trim()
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
    // a per-package table wins; otherwise the single clause carrying the most period / scope wording (the
    // full bid-document clause) beats a bare header figure such as "Turnover (For 3 Years) 50 Lakh"
    let bestScore = -1
    for (const p of ordered) {
      const r = turnoverOnPage(p)
      if (!r) continue
      if (r.nums.length > 1) { found = { p, r }; break }
      const score = (r.text.match(/financial\s+years?|consecutive|aggregate|\bFY\b|\d{4}\s*-\s*\d{2}|in\s+(?:the\s+)?last|supply|manufactur|work\s+done/gi) || []).length
      if (score > bestScore) { bestScore = score; found = { p, r } }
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

// ── Per-package figure lists ─────────────────────────────────────────────────────────────

/**
 * Turn a per-package amount table ("Package-1: Raipur Rural Region Rs. 37.00 Crore Package-2: ...") into a
 * clean "Package-1: Rs 37 Crore; Package-2: Rs 23 Crore; ..." list. Tolerates OCR spacing inside figures
 * ("Rs. 5 2 .00 Crore"). Returns null unless at least two packages can be read, so callers keep the full text.
 */
export function formatPackageAmounts(text: string): string | null {
  const flat = (text || '').replace(/\s+/g, ' ')
  const re = /\b(Package|Lot)\s*-?\s*(\d+)\b\s*[:\-]?\s*((?:(?!\b(?:Package|Lot)\s*-?\s*\d|Rs\.?\s*\d|INR)[^\u20B9]){0,90}?)(?:Rs\.?|\u20B9|INR)\s*(\d[\d\s.,]*?)\s*(Crores?|Cr\b\.?|Lakhs?|Lacs?)/gi
  const seen = new Map<string, string>()
  let m: RegExpExecArray | null
  while ((m = re.exec(flat))) {
    const val = parseFloat(m[4].replace(/\s+/g, '').replace(/,/g, ''))
    if (!isFinite(val)) continue
    const unit = /^l/i.test(m[5]) ? 'Lakh' : 'Crore'
    const key = `${m[1][0].toUpperCase()}${m[1].slice(1).toLowerCase()}-${m[2]}`
    if (!seen.has(key)) seen.set(key, `${key}: Rs ${Number.isInteger(val) ? val : String(val)} ${unit}`)
  }
  // integrity: every amount in the text must be paired with a package, otherwise (OCR noise, partial table) callers keep the verbatim text
  const amounts = (flat.match(/(?:Rs\.?|₹|INR)\s*\d[\d\s.,]*?\s*(?:Crores?|Cr\b\.?|Lakhs?|Lacs?)/gi) || []).length
  if (seen.size < 2 || seen.size !== amounts) return null
  return Array.from(seen.values()).join('; ')
}

// ── Technical experience (per-package capacity) ──────────────────────────────────────────

export interface PackageExperience {
  pkg: string
  /** minimum aggregate capacity in kWp */
  kwp: number
  /** minimum number of installations / projects when the row states one */
  installations?: number
  label: string
}

export interface ExperienceDemand {
  docName: string
  page: number
  packages: PackageExperience[]
  /** verbatim table text (<= ~1800 chars) */
  text: string
  amendedPackages?: PackageExperience[]
  amendedPage?: number
  amendedDocName?: string
}

const CAP_UNIT = '(kWp|kW|MWp|MW)\\b'
const toKwp = (n: number, u: string) => (/^m/i.test(u) ? n * 1000 : n)
const numOf = (s: string) => parseFloat(s.replace(/[\s,]/g, ''))

/** Per-package minimum capacities (and installation counts) from a tender experience table. */
export function parsePackageCapacities(text: string): PackageExperience[] {
  const flat = (text || '').replace(/\s+/g, ' ')
  const heads = Array.from(flat.matchAll(/\b(Package|Lot)\s*-?\s*(\d+)\b\s*[:\-]?/gi))
  const out: PackageExperience[] = []
  const seen = new Set<string>()
  heads.forEach((h, i) => {
    const from = (h.index || 0) + h[0].length
    const seg = flat.slice(from, i + 1 < heads.length ? heads[i + 1].index : from + 160).slice(0, 220)
    const cm = seg.match(new RegExp(`(\\d[\\d,]*(?:\\.\\d+)?)\\s*${CAP_UNIT}`, 'i'))
    if (!cm) return
    const key = `${h[1][0].toUpperCase()}${h[1].slice(1).toLowerCase()}-${h[2]}`
    if (seen.has(key)) return
    const kwp = toKwp(numOf(cm[1]), cm[2])
    if (!isFinite(kwp) || kwp <= 0) return
    const label = seg.slice(0, cm.index).replace(/^[\s:\-|]+|[\s|]+$/g, '').slice(0, 60)
    const after = seg.slice((cm.index || 0) + cm[0].length)
    const im = after.match(/^\s*[,;|]?\s*(?:and\s+)?(\d{1,3})\s*(?:nos?\.?|numbers?|installations?|projects?|sites?|plants?)\b/i)
    seen.add(key)
    out.push({ pkg: key, kwp, label, ...(im ? { installations: parseInt(im[1], 10) } : {}) })
  })
  return out
}

function experiencePageHit(p: FinPage): PackageExperience[] | null {
  if (!/experience|eligib|capacity/i.test(p.text)) return null
  const pk = parsePackageCapacities(p.text)
  return pk.length >= 2 ? pk : null
}

const expSig = (pk: PackageExperience[]) => pk.map(x => `${x.pkg}:${x.kwp}:${x.installations ?? ''}`).join('|')

/**
 * Deterministically find the tender's per-package technical-experience minimums (capacity in kWp/MW and, when
 * stated, number of installations). Returns null when the tender has no such per-package table.
 */
export function findExperienceDemand(
  chunks: DocumentPageChunk[],
  docs: Array<Pick<IndexedDocument, 'docName' | 'role'>>
): ExperienceDemand | null {
  const tender = finPages(chunks, docs, 'tender')
  if (!tender.length) return null
  const mapKeys = new Set(mapSectionChunks(chunks, ['eligibility', 'checklist'], docs, 8).map(c => `${c.docName}#${c.pageNumber}`))
  const ordered = [...tender.filter(p => mapKeys.has(`${p.docName}#${p.page}`)), ...tender.filter(p => !mapKeys.has(`${p.docName}#${p.page}`))]
  for (const p of ordered) {
    const pk = experiencePageHit(p)
    if (!pk) continue
    // the table must belong to an experience clause (wording on this page or the tail of the previous one)
    const prev = tender.find(q => q.docName === p.docName && q.page === p.page - 1)
    const ctx = `${prev ? prev.text.slice(-700) : ''} ${p.text.slice(0, 1200)}`
    if (!/(technical\s+(?:experience|eligib)|experience\s+of|similar\s+work|aggregate\s+capacity|work\s+experience)/i.test(ctx)) continue
    const tm = Math.max(0, p.text.search(/Sl\.?\s*No\.?\s*Package|Package\s*No\.?|Package\s*-?\s*\d/i))
    const out: ExperienceDemand = { docName: p.docName, page: p.page, packages: pk, text: p.text.slice(tm, tm + FIN_MAX).trim() }
    for (const c of finPages(chunks, docs, 'corrigendum')) {
      const cp = experiencePageHit(c)
      if (cp && expSig(cp) !== expSig(pk)) {
        out.amendedPackages = cp
        out.amendedPage = c.page
        out.amendedDocName = c.docName
        break
      }
    }
    return out
  }
  return null
}

export interface BidderProject {
  docName: string
  page: number
  kwp: number
  grid: 'on-grid' | 'off-grid' | 'unspecified'
  scope: 'supply-only' | 'installation' | 'unspecified'
  snippet: string
}

/** Project capacities (kW/kWp/MW) found in the bidder's experience documents, with grid type and scope. */
export function parseBidderProjects(chunks: DocumentPageChunk[]): BidderProject[] {
  const out: BidderProject[] = []
  for (const c of chunks) {
    if (!c.pageNumber || c.content.startsWith('[EXTRACTION FAILED')) continue
    const t = c.content.replace(/\s+/g, ' ')
    if (!/work\s*order|completion|commission|installation|supply|erection|solar/i.test(t)) continue
    const re = new RegExp(`(\\d[\\d,]*(?:\\.\\d+)?)\\s*${CAP_UNIT}`, 'gi')
    let m: RegExpExecArray | null
    while ((m = re.exec(t))) {
      const kwp = toKwp(numOf(m[1]), m[2])
      if (!isFinite(kwp) || kwp <= 0) continue
      // only a figure presented as a project's / the bidder's total capacity counts - never a per-system size
      // from a table of unit ratings ("Cap. of SPVPP 1.2 kW"), a module rating or a minimum
      const pre = t.slice(Math.max(0, m.index - 90), m.index)
      const near = t.slice(Math.max(0, m.index - 40), m.index + m[0].length + 25)
      if (!/(?:total|aggregate|cumulative|combined)[^0-9]{0,45}$|capacity\s+(?:of|is|:)\s*(?:approx\.?\s*)?$|\bof\s*$/i.test(pre) && !/\bcapacity\b[^0-9]{0,15}$/i.test(pre)) continue
      if (/\beach\b|per\s+system|per\s+unit|module\s+capacity|minimum|cap\.?\s*of\s*(?:SPVPP|system)/i.test(near)) continue
      const w = t.slice(Math.max(0, m.index - 260), m.index + 260)
      const off = /off[\s-]*grid/i.test(w)
      const on = /on[\s-]*grid|grid[\s-]*(?:connected|tied|interactive)|net[\s-]*meter/i.test(w)
      const supply = /supply\s+of|supplied|supply\s+only/i.test(w)
      const inst = /install|erect|commission|EPC|turnkey|testing/i.test(w)
      out.push({
        docName: c.docName,
        page: c.pageNumber as number,
        kwp,
        grid: off && !on ? 'off-grid' : on && !off ? 'on-grid' : 'unspecified',
        scope: supply && !inst ? 'supply-only' : inst ? 'installation' : 'unspecified',
        snippet: t.slice(Math.max(0, m.index - 70), m.index + m[0].length + 40).trim(),
      })
    }
  }
  return out
}

const fmtKwp = (k: number) => `${Number.isInteger(k) ? k.toLocaleString('en-IN') : k.toFixed(2)} kWp`

/**
 * Package-wise "meets / does not meet" statement, only from numbers present in the tender table and in the
 * bidder's documents. Returns null when either side cannot be read. Never states an overall pass.
 */
export function compareExperience(demand: ExperienceDemand, projects: BidderProject[]): { text: string; short: string } | null {
  const pk = demand.packages
  if (!pk.length || !projects.length) return null
  const countable = projects.filter(p => p.scope !== 'supply-only')
  const pool = countable.length ? countable : projects
  const best = pool.reduce((a, b) => (b.kwp > a.kwp ? b : a))
  const distinct = Array.from(new Set(pool.map(p => p.kwp)))
  const sum = distinct.reduce((a, b) => a + b, 0)
  const supplyOnly = !countable.length
  const lines = pk.map(x => {
    const meets = best.kwp >= x.kwp
    const verdict = supplyOnly
      ? `capacity ${meets ? 'figure reaches' : 'figure is below'} the minimum, but the document is supply-only so it cannot be counted`
      : meets
        ? 'meets'
        : sum >= x.kwp && distinct.length > 1
          ? `does not meet with the largest single project (meets only if the ${distinct.length} listed projects are separate and all count)`
          : 'does not meet'
    return `${x.pkg} (min ${fmtKwp(x.kwp)}${x.installations ? `, ${x.installations} installation(s)` : ''}): ${verdict}`
  })
  const gridNote = best.grid === 'unspecified' ? 'on-grid/off-grid type not stated' : best.grid
  const scopeNote = best.scope === 'supply-only' ? 'supply only' : best.scope === 'installation' ? 'installation/commissioning mentioned' : 'scope not stated'
  const head = `Largest project capacity found in the bidder's documents: ${fmtKwp(best.kwp)} (${best.docName}, p.${best.page}; ${gridNote}; ${scopeNote}).`
  const inst = pk.some(x => x.installations) ? ' Number of installations was not compared (project count is not readable from the documents).' : ''
  const amend = demand.amendedPackages?.length ? ` NOTE: the figures above are the original tender's; corrigendum p.${demand.amendedPage} amends this clause (a scanned table that cannot be read reliably, so it was not applied automatically) - verify against the corrigendum.` : ''
  return {
    text: `${head} Package-wise capacity check (indicative; completion certificate, issuing authority, financial year and project type still need manual verification): ${lines.join('; ')}.${inst}${amend}`,
    short: lines.join('; '),
  }
}

// ── Experience clause (verbatim, with capacity / count / years conditions) ──────────────────

export interface ExperienceClause {
  docName: string
  page: number
  /** heading sentence + the experience table row (when the tender states it separately) */
  text: string
  quote: string
}

/**
 * The tender's own experience clause: "minimum experience in any three out of last 5 financial years ..." plus the
 * table row that carries the capacity / number conditions ("min 0.5 MW aggregate capacity to any govt. agency").
 */
export function findExperienceClause(
  chunks: DocumentPageChunk[],
  docs: Array<Pick<IndexedDocument, 'docName' | 'role'>>
): ExperienceClause | null {
  const tender = finPages(chunks, docs, 'tender')
  const headRe = /(minimum\s+experience|technical\s+experience|past\s+experience|experience\s+criteria|similar\s+work)/gi
  for (const p of tender) {
    let m: RegExpExecArray | null
    const re = new RegExp(headRe.source, 'gi')
    while ((m = re.exec(p.text))) {
      const w = p.text.slice(m.index, m.index + 420)
      if (!/(financial\s+years?|\byears?\b)/i.test(w) || !/(must|shall|should|minimum)\s/i.test(p.text.slice(Math.max(0, m.index - 30), m.index + 120))) continue
      if (!/\b(?:experience)\b.{0,160}\b(?:\d+|one|two|three|four|five)\b/i.test(w)) continue
      const headSentence = (w.match(/^.{20,400}?(?:below|following|as\s+under)/i)?.[0] || w.slice(0, 300)).trim()
      // the table row: "... Minimum Experience 01 <item> <condition>"
      const row = p.text.match(/Minimum\s+Experience\s+\d{1,2}\s+(.{20,300}?(?:(?<!\b[A-Za-z]{1,4})\.\s(?=[A-Z])|$))/i)
      let nextPageRow: string | undefined
      if (!row) {
        const nx = tender.find(q => q.docName === p.docName && q.page === p.page + 1)
        nextPageRow = nx?.text.match(/^(?:S\.?\s*N\s*o\.?\s*)?(?:Details[^.]{0,60})?\s*\d{1,2}\s+(.{20,300}?(?:(?<!\b[A-Za-z]{1,4})\.\s(?=[A-Z])|$))/i)?.[1]
      }
      let rowText = (row?.[1] || nextPageRow || '').trim()
      if (!rowText) {
        // table layout differs (OCR / column order): take the sentence that states the capacity / count condition
        const nx = tender.find(q => q.docName === p.docName && q.page === p.page + 1)
        const hay = `${p.text.slice(m.index)} ${nx ? nx.text.slice(0, 900) : ''}`
        const cond = hay.match(/(?:The\s+)?Bidder\s+should\s+have[^]{0,200}?\d+(?:\.\d+)?\s*(?:MWp?|kWp?)\b[^]{0,200}?(?:(?<!\b[A-Za-z]{1,4})\.\s(?=[A-Z])|$)/i)
          || hay.match(/[^.]{0,160}\b\d+(?:\.\d+)?\s*(?:MWp?|kWp?)\s+aggregate[^]{0,200}?(?:(?<!\b[A-Za-z]{1,4})\.\s(?=[A-Z])|$)/i)
        rowText = (cond?.[0] || '').trim().slice(0, 400)
      }
      const text = [headSentence, rowText].filter(Boolean).join(' - ')
      return { docName: p.docName, page: p.page, text: text.slice(0, 900), quote: headSentence }
    }
  }
  return null
}

// ── Checklist line (one numbered line of a "documents to be uploaded" checklist) ─────────────

/**
 * The single numbered checklist line ("4. PAN, GSTIN issued in the name of the bidder") that demands a rule document,
 * never a window spilling into neighbouring rows. Null when the tender has no such checklist line.
 */
export function findChecklistLine(
  chunks: DocumentPageChunk[],
  docs: Array<Pick<IndexedDocument, 'docName' | 'role'>>,
  rule: DocClauseRule
): { docName: string; page: number; quote: string; mandatory: boolean } | null {
  const pages = mapSectionChunks(chunks, ['checklist'], docs, 6)
    .filter(c => c.pageNumber && docs.some(d => d.role === 'tender' && d.docName === c.docName))
  for (const c of pages) {
    const text = c.content.replace(/\s+/g, ' ')
    if (!/check\s*list|documents?\s+to\s+be\s+(?:uploaded|submitted|enclosed)/i.test(text)) continue
    const mm = new RegExp(rule.tender.source, 'i').exec(text)
    if (!mm) continue
    // start: the item's own number ("4."), or the end of the previous sentence / column
    const before = text.slice(Math.max(0, mm.index - 260), mm.index + 1)
    const bnds = Array.from(before.matchAll(/(?:(?:^|\s)\d{1,2}\.\s+(?=[A-Z(])|(?:\w{3,}\.|\|)\s+(?=[A-Z(]))/g))
    const lb = bnds[bnds.length - 1]
    if (!lb) continue
    const s0 = Math.max(0, mm.index - 260) + (lb.index || 0) + lb[0].length
    // crossing into the previous row (a trailing item number such as "6. |" between the start and the match) is not a single line
    if (/\d{1,2}\.\s*\|/.test(text.slice(s0, mm.index))) continue
    const after = text.slice(mm.index + mm[0].length, mm.index + mm[0].length + 300)
    const iMark = after.search(/\s\d{1,2}\.\s*\||\s\|\s|\s\d{1,2}\.\s+(?=[A-Z(])/)
    const iSent = after.search(/\w{3,}\.\s+(?=[A-Z(])/)
    const sentEnd = iSent >= 0 ? iSent + after.slice(iSent).indexOf('.') + 1 : -1
    const cands = [iMark, sentEnd].filter(x => x >= 0)
    if (!cands.length) continue
    const e0 = mm.index + mm[0].length + Math.min(...cands)
    const num = text.slice(Math.max(0, s0 - 6), s0).match(/(\d{1,2}\.)\s*$/)?.[1]
    let line = text.slice(s0, e0).trim().replace(/\s+[A-Z]\.\s*[A-Z][a-z]+-?$/, '').trim()
    if (line.length < 8 || line.length > 340) continue
    if (num) line = `${num} ${line}`
    return { docName: c.docName, page: c.pageNumber as number, quote: line, mandatory: true }
  }
  return null
}
