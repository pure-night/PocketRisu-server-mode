export interface PoTranslatableEntry {
    index: number
    msgId: string
    note: string
    speaker: string
    msgstrStartLine: number
    msgstrEndLine: number
    lineNumber: number
}

export interface ParsedPoFile {
    lines: string[]
    eol: '\n' | '\r\n'
    hasTrailingNewline: boolean
    entries: PoTranslatableEntry[]
}

export interface ParsePoResult {
    ok: boolean
    file?: ParsedPoFile
    error?: string
}

export interface ParsePoQuotedResult {
    ok: boolean
    value?: string
    error?: string
}

/**
 * Parses a gettext PO double-quoted string literal (e.g. `"Hello \"world\"\n"`).
 * Strictly validates quotes and escape sequences so malformed files fail
 * explicitly instead of silently corrupting output.
 */
export function parsePoQuotedString(raw: string): ParsePoQuotedResult {
    const trimmed = raw.trim()
    if (trimmed.length < 2 || !trimmed.startsWith('"') || !trimmed.endsWith('"')) {
        return { ok: false, error: 'Expected a quoted string' }
    }
    const inner = trimmed.slice(1, -1)
    let out = ''
    for (let i = 0; i < inner.length; i++) {
        const ch = inner[i]
        if (ch === '"') {
            return { ok: false, error: 'Unescaped quote inside PO string' }
        }
        if (ch !== '\\') {
            out += ch
            continue
        }
        if (i + 1 >= inner.length) {
            return { ok: false, error: 'Unterminated escape sequence in PO string' }
        }
        const next = inner[++i]
        switch (next) {
            case 'n': out += '\n'; break
            case 'r': out += '\r'; break
            case 't': out += '\t'; break
            case '"': out += '"'; break
            case '\\': out += '\\'; break
            case 'a': out += '\x07'; break
            case 'b': out += '\b'; break
            case 'f': out += '\f'; break
            case 'v': out += '\v'; break
            default:
                // Preserve unknown escape sequences safely rather than dropping backslashes.
                out += '\\' + next
                break
        }
    }
    return { ok: true, value: out }
}

function escapePoSegment(segment: string): string {
    let out = ''
    for (let i = 0; i < segment.length; i++) {
        const ch = segment[i]
        switch (ch) {
            case '\\': out += '\\\\'; break
            case '"': out += '\\"'; break
            case '\t': out += '\\t'; break
            case '\r': out += '\\r'; break
            case '\n': out += '\\n'; break
            default: out += ch; break
        }
    }
    return out
}

/**
 * Formats a translated string into valid gettext PO `msgstr` line(s).
 * Single-line strings become `msgstr "..."`; multiline strings become
 * `msgstr ""` followed by quoted lines preserving exact `\n` breaks.
 */
export function formatPoMsgstrLines(translated: string): string[] {
    const normalized = translated.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
    if (!normalized.includes('\n')) {
        return [`msgstr "${escapePoSegment(normalized)}"`]
    }

    const lines: string[] = ['msgstr ""']
    let start = 0
    for (let i = 0; i < normalized.length; i++) {
        if (normalized[i] === '\n') {
            lines.push(`"${escapePoSegment(normalized.slice(start, i + 1))}"`)
            start = i + 1
        }
    }
    if (start < normalized.length) {
        lines.push(`"${escapePoSegment(normalized.slice(start))}"`)
    }
    return lines
}

/**
 * Parses a gettext `.po` file while preserving original line ranges for lossless
 * reconstruction of headers, metadata, comments, flags, `msgctxt`, `msgid`,
 * line endings, and EOF formatting. Explicitly rejects unsupported constructs
 * (plural forms, malformed quotes, truncated entries) instead of silently
 * corrupting the file.
 */
export function parsePoFile(raw: string): ParsePoResult {
    if (typeof raw !== 'string') {
        return { ok: false, error: 'PO file content must be text' }
    }
    if (raw.includes('\0')) {
        return { ok: false, error: 'Unsupported binary content (NUL byte) in .po file' }
    }

    const eol: '\n' | '\r\n' = raw.includes('\r\n') ? '\r\n' : '\n'
    const hasTrailingNewline = raw.endsWith('\n')
    const split = raw.split(/\r?\n/)
    const lines = hasTrailingNewline ? split.slice(0, -1) : split

    const entries: PoTranslatableEntry[] = []

    type Section = 'none' | 'msgctxt' | 'msgid' | 'msgstr'
    let section: Section = 'none'
    let hasMsgctxt = false
    let hasMsgid = false
    let msgidLineNumber = 0
    let msgidValue = ''
    let hasMsgstr = false
    let msgstrStartLine = -1
    let msgstrEndLine = -1
    let note = ''
    let speaker = ''

    const flushEntry = (): string | null => {
        if (hasMsgid && !hasMsgstr) {
            return `Unsupported or incomplete .po entry: missing msgstr for msgid at line ${msgidLineNumber}`
        }
        if (hasMsgid && hasMsgstr) {
            // Standard PO header has empty msgid and no msgctxt; keep verbatim.
            if (msgidValue !== '') {
                entries.push({
                    index: entries.length,
                    msgId: msgidValue,
                    note,
                    speaker,
                    msgstrStartLine,
                    msgstrEndLine,
                    lineNumber: msgidLineNumber,
                })
            }
        }
        section = 'none'
        hasMsgctxt = false
        hasMsgid = false
        msgidLineNumber = 0
        msgidValue = ''
        hasMsgstr = false
        msgstrStartLine = -1
        msgstrEndLine = -1
        note = ''
        speaker = ''
        return null
    }

    for (let i = 0; i < lines.length; i++) {
        const lineNumber = i + 1
        // Ignore the BOM for matching only. Rebuilding uses the original lines.
        const line = i === 0 ? lines[i].replace(/^\uFEFF/, '') : lines[i]
        const trimmed = line.trim()

        if (trimmed === '') {
            const err = flushEntry()
            if (err) return { ok: false, error: err }
            continue
        }

        if (trimmed.startsWith('#')) {
            // Comments after a completed entry begin the next entry block.
            if (hasMsgid && hasMsgstr) {
                const err = flushEntry()
                if (err) return { ok: false, error: err }
            } else if (hasMsgid && !hasMsgstr) {
                return {
                    ok: false,
                    error: `Unexpected comment inside incomplete .po entry at line ${lineNumber}`,
                }
            }

            const noteMatch = line.match(/^#\.\s*Notes?\s*=\s*(.*)$/)
            if (noteMatch) {
                note = noteMatch[1].trim()
            } else {
                const speakerMatch = line.match(/^#\.\s*Speaker\s*=\s*(.*)$/)
                if (speakerMatch) {
                    speaker = speakerMatch[1].trim()
                }
            }
            continue
        }

        if (/^msgid_plural(?:\s|$)/.test(trimmed) || /^msgstr\s*\[/.test(trimmed)) {
            return {
                ok: false,
                error: `Unsupported .po plural form at line ${lineNumber} (msgid_plural / msgstr[n] is not supported)`,
            }
        }

        if (/^msgctxt(?:\s|$)/.test(trimmed)) {
            if (hasMsgid && hasMsgstr) {
                const err = flushEntry()
                if (err) return { ok: false, error: err }
            } else if (hasMsgid || hasMsgctxt) {
                return {
                    ok: false,
                    error: `Unexpected msgctxt at line ${lineNumber}`,
                }
            }
            const rest = trimmed.slice('msgctxt'.length)
            const parsed = parsePoQuotedString(rest)
            if (!parsed.ok) {
                return { ok: false, error: `Malformed msgctxt string at line ${lineNumber}: ${parsed.error}` }
            }
            hasMsgctxt = true
            section = 'msgctxt'
            continue
        }

        if (/^msgid(?:\s|$)/.test(trimmed)) {
            if (hasMsgid && hasMsgstr) {
                const err = flushEntry()
                if (err) return { ok: false, error: err }
            } else if (hasMsgid) {
                return {
                    ok: false,
                    error: `Duplicate msgid without msgstr at line ${lineNumber}`,
                }
            }
            const rest = trimmed.slice('msgid'.length)
            const parsed = parsePoQuotedString(rest)
            if (!parsed.ok) {
                return { ok: false, error: `Malformed msgid string at line ${lineNumber}: ${parsed.error}` }
            }
            hasMsgid = true
            msgidLineNumber = lineNumber
            msgidValue = parsed.value
            section = 'msgid'
            continue
        }

        if (/^msgstr(?:\s|$)/.test(trimmed)) {
            if (!hasMsgid) {
                return {
                    ok: false,
                    error: `Unexpected msgstr without preceding msgid at line ${lineNumber}`,
                }
            }
            if (hasMsgstr) {
                return {
                    ok: false,
                    error: `Duplicate msgstr at line ${lineNumber}`,
                }
            }
            const rest = trimmed.slice('msgstr'.length)
            const parsed = parsePoQuotedString(rest)
            if (!parsed.ok) {
                return { ok: false, error: `Malformed msgstr string at line ${lineNumber}: ${parsed.error}` }
            }
            hasMsgstr = true
            msgstrStartLine = i
            msgstrEndLine = i
            section = 'msgstr'
            continue
        }

        if (trimmed.startsWith('"')) {
            if (section === 'none') {
                return {
                    ok: false,
                    error: `Unexpected quoted continuation line outside entry at line ${lineNumber}`,
                }
            }
            const parsed = parsePoQuotedString(trimmed)
            if (!parsed.ok) {
                return { ok: false, error: `Malformed continuation string at line ${lineNumber}: ${parsed.error}` }
            }
            if (section === 'msgid') {
                msgidValue += parsed.value
            } else if (section === 'msgstr') {
                msgstrEndLine = i
            }
            continue
        }

        return {
            ok: false,
            error: `Unsupported or unrecognized .po directive at line ${lineNumber}`,
        }
    }

    const finalErr = flushEntry()
    if (finalErr) {
        return { ok: false, error: finalErr }
    }

    return {
        ok: true,
        file: {
            lines,
            eol,
            hasTrailingNewline,
            entries,
        },
    }
}

export function buildPoEntryPrompt(entry: Pick<PoTranslatableEntry, 'msgId' | 'note' | 'speaker'>): string {
    let text = entry.msgId
    if (entry.speaker) {
        text = `Speaker: ${entry.speaker}\n${text}`
    }
    if (entry.note) {
        text = `Note: ${entry.note}\n${text}`
    }
    return text
}

/**
 * Rebuilds the `.po` file by replacing only the `msgstr` line ranges of entries
 * present in `translations`. Unprocessed or failed entries keep their original
 * `msgstr` lines verbatim, preserving a valid `.po` file even on partial runs.
 */
export function rebuildPoFile(
    parsed: ParsedPoFile,
    translations: ReadonlyMap<number, string>,
): string {
    const replacements = new Map<number, { endLine: number; newLines: string[] }>()
    for (const entry of parsed.entries) {
        const translated = translations.get(entry.index)
        if (translated === undefined) continue
        replacements.set(entry.msgstrStartLine, {
            endLine: entry.msgstrEndLine,
            newLines: formatPoMsgstrLines(translated),
        })
    }

    const outLines: string[] = []
    for (let i = 0; i < parsed.lines.length; i++) {
        const rep = replacements.get(i)
        if (rep) {
            outLines.push(...rep.newLines)
            i = rep.endLine
        } else {
            outLines.push(parsed.lines[i])
        }
    }

    let body = outLines.join(parsed.eol)
    if (parsed.hasTrailingNewline) {
        body += parsed.eol
    }
    return body
}

export function deriveTranslatedPoFileName(sourceFileName: string | undefined): string {
    const raw = typeof sourceFileName === 'string' ? sourceFileName.trim() : ''
    const base = raw.split(/[\\/]/).pop()?.replace(/[\r\n\0"<>:|?*]/g, '') ?? ''
    if (!base) return 'translated.po'
    const safe = base.slice(0, 120)
    if (safe.toLowerCase().startsWith('translated-')) {
        return safe.toLowerCase().endsWith('.po') ? safe : `${safe}.po`
    }
    return safe.toLowerCase().endsWith('.po') ? `translated-${safe}` : `translated-${safe}.po`
}
