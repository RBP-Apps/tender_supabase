import type { CorrigendumChangeExtracted } from '@/lib/corrigendum-extraction-schema'

// The UI writes a change's revisedValue straight into a tender field. A model that answers
// "Updated as per the new extension" for the deadline would therefore wipe real data, so every
// mapped change is format-checked here; anything that does not look like its field becomes an
// unmapped note ("none") instead of an overwrite.

const MONTHS: Record<string, number> = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 }
const pad = (n: number) => String(n).padStart(2, '0')

/** First calendar date found in free text -> YYYY-MM-DD, else null. Handles 2026-09-10, 10.09.2026, 10/09/26, "10 Sep 2026". */
export function isoDateFromText(text: string): string | null {
  const t = text || ''
  let m = t.match(/\b(20\d{2})-(\d{2})-(\d{2})\b/)
  if (m) return `${m[1]}-${m[2]}-${m[3]}`
  m = t.match(/\b(\d{1,2})[./-](\d{1,2})[./-](\d{4}|\d{2})\b/)
  if (m) {
    const y = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3])
    const mo = Number(m[2])
    const d = Number(m[1])
    if (mo >= 1 && mo <= 12 && d >= 1 && d <= 31) return `${y}-${pad(mo)}-${pad(d)}`
  }
  m = t.match(/\b(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3,9})[a-z]*\.?,?\s+(\d{4})\b/)
  if (m && MONTHS[m[2].slice(0, 3).toLowerCase()]) return `${m[3]}-${pad(MONTHS[m[2].slice(0, 3).toLowerCase()])}-${pad(Number(m[1]))}`
  return null
}

/** First clock time in free text -> "HH:MM Hrs.", else null. Handles 15:00, 3:00 PM, 3 PM, 5.30 pm. */
export function timeFromText(text: string): string | null {
  const t = text || ''
  // drop calendar dates first so "10.09.2026" is never read as the time 10:09
  const tt = t.replace(/\b\d{1,4}[./-]\d{1,2}[./-]\d{2,4}\b/g, ' ')
  let m = tt.match(/\b(\d{1,2})\s*[:.]\s*(\d{2})\s*(a\.?m\.?|p\.?m\.?)?/i)
  let h: number
  let min: number
  let ap: string | undefined
  if (m) {
    h = Number(m[1])
    min = Number(m[2])
    ap = m[3]
  } else {
    m = tt.match(/\b(\d{1,2})\s*(a\.?m\.?|p\.?m\.?)/i)
    if (!m) return null
    h = Number(m[1])
    min = 0
    ap = m[2]
  }
  if (ap) {
    const pm = /^p/i.test(ap)
    if (pm && h < 12) h += 12
    if (!pm && h === 12) h = 0
  }
  if (h > 23 || min > 59) return null
  return `${pad(h)}:${pad(min)} Hrs.`
}

/** "Package-1: 92; Package-2: 24 ..." -> [{key, lakh}] ; needs at least 2 pairs. */
export function parsePackageValues(text: string): { key: string; lakh: string }[] {
  const out: { key: string; lakh: string }[] = []
  for (const part of (text || '').split(/[;\n]+/)) {
    const m = part.match(/^\s*(.+?)\s*[:=]\s*(?:rs\.?|₹)?\s*(\d+(?:\.\d+)?)/i)
    if (m && m[1].length <= 60) out.push({ key: m[1].trim(), lakh: m[2] })
  }
  return out.length >= 2 ? out : []
}

const isMoney = (s: string) => /\d/.test(s) && /(rs\.?|₹|inr|crore|\bcr\b|lakh|lac)/i.test(s) && s.length <= 80
const digitsOnly = (s: string) => {
  const m = s.trim().match(/^(?:rs\.?|₹)?\s*([\d,]+(?:\.\d+)?)\s*(?:\/-|only)?$/i)
  return m ? m[1] : null
}

export function sanitizeCorrigendumChanges(changes: CorrigendumChangeExtracted[]): CorrigendumChangeExtracted[] {
  const out: CorrigendumChangeExtracted[] = []
  let timeSeen = false
  const demote = (c: CorrigendumChangeExtracted): CorrigendumChangeExtracted => ({ ...c, targetField: 'none' })

  for (const c0 of changes) {
    let c = { ...c0 }
    const ctx = `${c.type} ${c.description} ${c.revisedValue}`
    switch (c.targetField) {
      case 'due': {
        const iso = isoDateFromText(c.revisedValue) || isoDateFromText(c.description)
        if (!iso) {
          c = demote(c)
          break
        }
        c.revisedValue = iso
        const tm = timeFromText(`${c0.revisedValue} ${c0.description}`)
        if (tm && !changes.some(x => x.targetField === 'bidDeadlineTime' && timeFromText(x.revisedValue))) {
          out.push(c)
          out.push({ ...c, type: 'Date / Schedule', targetField: 'bidDeadlineTime', originalValue: c.originalValue, revisedValue: tm, description: `Submission time stated with the extended date: ${tm}` })
          timeSeen = true
          continue
        }
        break
      }
      case 'bidDeadlineTime': {
        const tm = timeFromText(c.revisedValue)
        if (tm) {
          c.revisedValue = tm
          timeSeen = true
        } else c = demote(c)
        break
      }
      case 'tenderFeePerPackage':
      case 'financialRequirementCr': {
        const d = digitsOnly(c.revisedValue)
        if (d) c.revisedValue = d
        else c = demote(c)
        break
      }
      case 'bidValidityDays': {
        const m = c.revisedValue.length <= 40 ? c.revisedValue.match(/\b(\d{2,4})\b/) : null
        if (m) c.revisedValue = m[1]
        else c = demote(c)
        break
      }
      case 'value':
      case 'packageEmd': {
        const isEmd = c.targetField === 'packageEmd' || /\b(emd|earnest|bid security)\b/i.test(ctx)
        if (isEmd) {
          // per-package EMD revision: keep only if it really lists packages
          if (parsePackageValues(c.revisedValue).length) c.targetField = 'packageEmd'
          else c = demote(c)
        } else if (!isMoney(c.revisedValue)) c = demote(c)
        break
      }
      case 'corrigendumRef':
      case 'gstSection':
      case 'tenderFeePlusGst':
      case 'workName':
        if (!c.revisedValue || /^(as per|updated|revised|n\/a|na|null)\b/i.test(c.revisedValue.trim()) && c.revisedValue.trim().length < 40) c = demote(c)
        break
      default:
        break
    }
    out.push(c)
  }
  void timeSeen
  return out
}
