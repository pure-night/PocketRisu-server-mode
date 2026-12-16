import { beforeEach, describe, expect, test, vi } from 'vitest'
import {
    buildPoEntryPrompt,
    deriveTranslatedPoFileName,
    formatPoMsgstrLines,
    parsePoFile,
    rebuildPoFile,
} from '../process/files/poFile'

const suggestMocks = vi.hoisted(() => ({
    requestChatData: vi.fn(),
    db: {
        useAutoSuggestions: true,
        autoSuggestPrompt: '',
        autoSuggestPrefix: '',
        autoSuggestClean: true,
        subModel: 'gpt4',
        characters: [{
            chaId: 'char-1',
            name: 'Alice',
            chats: [{
                id: 'chat-1',
                message: [
                    { role: 'user', data: 'Hello' },
                    { role: 'char', data: 'Welcome back!' },
                ],
                suggestMessages: [] as string[],
            }],
        }],
    },
}))

vi.mock('../storage/database.svelte', () => ({
    getDatabase: () => suggestMocks.db,
}))

vi.mock('../process/request/request', () => ({
    requestChatData: suggestMocks.requestChatData,
}))

vi.mock('../util', () => ({
    getUserName: () => 'Bob',
    replacePlaceholders: (s: string) => s.replace(/\{\{char\}\}/g, 'Alice').replace(/\{\{user\}\}/g, 'Bob'),
}))

import {
    buildAutoSuggestPrompt,
    generateServerAutoSuggestions,
    isLocalAutoSuggestModel,
    parseAutoSuggestResult,
    shouldServerAutoSuggest,
} from '../process/autoSuggest'

describe('P4 autoSuggest shared helpers', () => {
    beforeEach(() => {
        vi.clearAllMocks()
        suggestMocks.db.useAutoSuggestions = true
        suggestMocks.db.autoSuggestPrompt = ''
        suggestMocks.db.autoSuggestPrefix = ''
        suggestMocks.db.autoSuggestClean = true
        suggestMocks.db.subModel = 'gpt4'
        suggestMocks.db.characters[0].chats[0].message = [
            { role: 'user', data: 'Hello', chatId: 'm1' } as any,
            { role: 'char', data: 'Welcome back!', chatId: 'm2' } as any,
        ]
        suggestMocks.db.characters[0].chats[0].suggestMessages = []
    })

    test('shouldServerAutoSuggest and isLocalAutoSuggestModel match original behavior', () => {
        expect(shouldServerAutoSuggest(suggestMocks.db as any)).toBe(true)
        suggestMocks.db.useAutoSuggestions = false
        expect(shouldServerAutoSuggest(suggestMocks.db as any)).toBe(false)
        expect(shouldServerAutoSuggest(null)).toBe(false)

        expect(isLocalAutoSuggestModel('textgen_webui')).toBe(true)
        expect(isLocalAutoSuggestModel('mancer')).toBe(true)
        expect(isLocalAutoSuggestModel('local_llama')).toBe(true)
        expect(isLocalAutoSuggestModel('gpt4')).toBe(false)
    })

    test('buildAutoSuggestPrompt and parseAutoSuggestResult preserve original format for cloud and local submodels', () => {
        const cloudPrompt = buildAutoSuggestPrompt(
            suggestMocks.db as any,
            { name: 'Alice' } as any,
            [{ role: 'user', data: 'Hi' }, { role: 'char', data: 'Hello there' }] as any,
        )
        expect(cloudPrompt).toHaveLength(2)
        expect(cloudPrompt![0].role).toBe('system')
        expect(cloudPrompt![1]).toEqual({ role: 'user', content: 'Bob:Hi,Alice:Hello there' })

        suggestMocks.db.subModel = 'textgen_webui'
        const localPrompt = buildAutoSuggestPrompt(
            suggestMocks.db as any,
            { name: 'Alice' } as any,
            [{ role: 'user', data: 'Hi' }, { role: 'char', data: 'Hello there' }] as any,
        )
        expect(localPrompt).toHaveLength(3)
        expect(localPrompt![0].role).toBe('system')
        expect(localPrompt![1]).toEqual({ role: 'user', content: 'Hi' })
        expect(localPrompt![2]).toEqual({ role: 'assistant', content: 'Hello there' })

        expect(parseAutoSuggestResult('- Say hello\nignored line\n- Ask a question\n-   \n')).toEqual([
            'Say hello',
            'Ask a question',
        ])
    })

    test('rejects a stale answer edit before a trailing comment', async () => {
        const chat = suggestMocks.db.characters[0].chats[0]
        chat.message.push({ role: 'char', data: 'comment', isComment: true } as any)
        suggestMocks.requestChatData.mockImplementationOnce(async () => {
            chat.message[1].data = 'Edited answer'
            return { type: 'success', result: '- Stale suggestion' }
        })
        const result = await generateServerAutoSuggestions(
            { chaId: 'char-1', chatId: 'chat-1' },
            { outputIds: new Set(['m2']) },
        )
        expect(suggestMocks.requestChatData).toHaveBeenCalledOnce()
        expect(result.generated).toBe(false)
        expect(chat.suggestMessages).toEqual([])
    })

    test('generateServerAutoSuggestions skips when disabled, rejects stale result if chat tail mutates, and persists fresh suggestions', async () => {
        const chat = suggestMocks.db.characters[0].chats[0]
        chat.suggestMessages = ['old']

        // Disabled -> zero calls
        suggestMocks.db.useAutoSuggestions = false
        const off = await generateServerAutoSuggestions({ chaId: 'char-1', chatId: 'chat-1' })
        expect(off.generated).toBe(false)
        expect(suggestMocks.requestChatData).not.toHaveBeenCalled()

        // Enabled + concurrent mutation -> stale discarded, old preserved
        suggestMocks.db.useAutoSuggestions = true
        suggestMocks.requestChatData.mockImplementationOnce(async () => {
            chat.message.push({ role: 'user', data: 'New user message', chatId: 'm3' } as any)
            return { type: 'success', result: '- Stale suggestion' }
        })
        const stale = await generateServerAutoSuggestions({ chaId: 'char-1', chatId: 'chat-1' })
        expect(stale.generated).toBe(false)
        expect(chat.suggestMessages).toEqual(['old'])

        // Enabled + clean char tail -> generated and saved
        chat.message.push({ role: 'char', data: 'Fresh reply', chatId: 'm4' } as any)
        suggestMocks.requestChatData.mockResolvedValueOnce({ type: 'success', result: '- Reply A\n- Reply B' })
        const ok = await generateServerAutoSuggestions({ chaId: 'char-1', chatId: 'chat-1' }, { outputIds: new Set(['m4']) })
        expect(ok).toEqual({ generated: true, suggestions: ['Reply A', 'Reply B'] })
        expect(chat.suggestMessages).toEqual(['Reply A', 'Reply B'])

        // Non-manual skips when outputIds do not match the room's last actual char message or tail is user
        suggestMocks.requestChatData.mockClear()
        const wrongId = await generateServerAutoSuggestions({ chaId: 'char-1', chatId: 'chat-1' }, { outputIds: new Set(['m-deleted']) })
        expect(wrongId.generated).toBe(false)
        chat.message.push({ role: 'user', data: 'Trailing user prompt', chatId: 'm5' } as any)
        const userTail = await generateServerAutoSuggestions({ chaId: 'char-1', chatId: 'chat-1' })
        expect(userTail.generated).toBe(false)
        expect(suggestMocks.requestChatData).not.toHaveBeenCalled()

        // Manual reroll still succeeds even with user tail or disabled flag
        suggestMocks.db.useAutoSuggestions = false
        suggestMocks.requestChatData.mockResolvedValueOnce({ type: 'success', result: '- Manual reply' })
        const manual = await generateServerAutoSuggestions({ chaId: 'char-1', chatId: 'chat-1' }, { manual: true })
        expect(manual).toEqual({ generated: true, suggestions: ['Manual reply'] })
    })
})

describe('P4 .po lossless parser and rebuilder', () => {
    test('keeps the UTF-8 BOM without hiding first-line metadata', () => {
        const raw = '\uFEFF#. Speaker = 주인공\r\nmsgid "Hello"\r\nmsgstr ""'
        const parsed = parsePoFile(raw)
        expect(parsed.file?.entries[0].speaker).toBe('주인공')
        expect(rebuildPoFile(parsed.file!, new Map([[0, '안녕']]))).toBe(raw.replace('""', '"안녕"'))
    })

    test('preserves headers, metadata, CRLF, missing trailing newline, quotes, escapes, multiline, comments, and >100 lines', () => {
        const lines: string[] = [
            '# Translator header comment',
            'msgid ""',
            'msgstr ""',
            '"Project-Id-Version: Game 1.0\\n"',
            '"Content-Type: text/plain; charset=UTF-8\\n"',
            '',
            '#. Note = Calm tone',
            '#. Speaker = Hero',
            'msgctxt "menu.title"',
            'msgid ""',
            '"Hello \\"world\\"\\n"',
            '"Second line"',
            'msgstr ""',
            '',
        ]
        // Add >100 lines of entries to verify no 100-line truncation bug
        for (let i = 1; i <= 40; i++) {
            lines.push(`#: script.rpy:${i * 10}`)
            lines.push(`msgid "Line ${i}"`)
            lines.push('msgstr ""')
            lines.push('')
        }
        // Remove final empty line to test no-trailing-newline preservation
        lines.pop()
        const raw = lines.join('\r\n')
        expect(raw.split('\r\n').length).toBeGreaterThan(120)

        const parsed = parsePoFile(raw)
        expect(parsed.ok).toBe(true)
        if (!parsed.ok) return

        expect(parsed.file.eol).toBe('\r\n')
        expect(parsed.file.hasTrailingNewline).toBe(false)
        expect(parsed.file.entries).toHaveLength(41)

        const first = parsed.file.entries[0]
        expect(first.note).toBe('Calm tone')
        expect(first.speaker).toBe('Hero')
        expect(first.msgId).toBe('Hello "world"\nSecond line')

        const prompt = buildPoEntryPrompt(first)
        expect(prompt).toContain('Note: Calm tone')
        expect(prompt).toContain('Speaker: Hero')
        expect(prompt).toContain('Hello "world"\nSecond line')

        // Rebuild with partial translations (translate entry 0 and entry 40 only)
        const translations = new Map<number, string>([
            [0, '안녕 "세계"\n두 번째 줄'],
            [40, '마지막 줄'],
        ])
        const rebuilt = rebuildPoFile(parsed.file, translations)

        // Header preserved intact, CRLF preserved, no trailing newline preserved
        expect(rebuilt).toContain('"Project-Id-Version: Game 1.0\\n"\r\n')
        expect(rebuilt.endsWith('\r\n')).toBe(false)
        expect(rebuilt).toContain('#. Note = Calm tone\r\n#. Speaker = Hero\r\nmsgctxt "menu.title"\r\n')
        expect(rebuilt).toContain('msgstr ""\r\n"안녕 \\"세계\\"\\n"\r\n"두 번째 줄"')
        expect(rebuilt).toContain('msgid "Line 40"\r\nmsgstr "마지막 줄"')
        // Untranslated middle entry kept intact
        expect(rebuilt).toContain('msgid "Line 20"\r\nmsgstr ""')

        // Round-trip re-parse must succeed cleanly with same 41 entries
        const reparsed = parsePoFile(rebuilt)
        expect(reparsed.ok).toBe(true)
        if (reparsed.ok) {
            expect(reparsed.file.entries).toHaveLength(41)
            expect(reparsed.file.entries[0].msgId).toBe('Hello "world"\nSecond line')
        }
    })

    test('explicitly rejects unsupported formats instead of silently corrupting them', () => {
        const plural = parsePoFile('msgid "One apple"\nmsgid_plural "%d apples"\nmsgstr[0] ""\nmsgstr[1] ""\n')
        expect(plural.ok).toBe(false)
        if (!plural.ok) expect(plural.error.toLowerCase()).toContain('plural')

        const malformed = parsePoFile('msgid "unterminated\nmsgstr ""\n')
        expect(malformed.ok).toBe(false)

        const incomplete = parsePoFile('msgid "no msgstr here"\n\nmsgid "next"\nmsgstr ""\n')
        expect(incomplete.ok).toBe(false)

        const nul = parsePoFile('msgid "a\0b"\nmsgstr ""\n')
        expect(nul.ok).toBe(false)

        const empty = parsePoFile('# only comments\nmsgid ""\nmsgstr ""\n"Content-Type: text/plain\\n"\n')
        expect(empty.ok).toBe(true)
        expect(empty.file?.entries).toHaveLength(0)
    })

    test('formatPoMsgstrLines and deriveTranslatedPoFileName handle edge cases', () => {
        expect(formatPoMsgstrLines('Single "line" \\ path')).toEqual(['msgstr "Single \\"line\\" \\\\ path"'])
        expect(formatPoMsgstrLines('A\nB\n')).toEqual(['msgstr ""', '"A\\n"', '"B\\n"'])
        expect(deriveTranslatedPoFileName('game.po')).toBe('translated-game.po')
        expect(deriveTranslatedPoFileName('GAME.PO')).toBe('translated-GAME.PO')
        expect(deriveTranslatedPoFileName('translated-game.po')).toBe('translated-game.po')
    })
})
