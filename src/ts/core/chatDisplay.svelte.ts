import { untrack } from 'svelte'
import { getInitialChatLoadPages } from '../chatLoadPages'
import { getModules } from '../process/modules'
import { createSimpleCharacter } from '../stores.svelte'
import { ParseMarkdown, risuChatParser } from '../parser/parser.svelte'
import { getDatabase, type Chat, type character } from '../storage/database.svelte'
import { resolveActiveChat, type ActiveChat } from './activeChat'
import { setServerChatScreen } from './pluginUiCore'

export type DisplayTarget = ActiveChat & {
    messageId: string
    index: number
    swipe: number
    text: string
}

type Rendered = DisplayTarget & { input: string; output: string; html: string; state: string }
const MAX_RECENT_OUTPUTS = 20

function displayRules(char: character, chat: Chat) {
    const db = getDatabase()
    // The same module ID can now refer to an updated module or a different
    // persona. Resolve the live rules, never cache whole cards or assets.
    const rules = getModules(true).map(m => [m.id, m.regex, m.trigger, m.lowLevelAccess])
    return JSON.stringify([chat.modules, char.modules, db.enabledModules, chat.bindedPersona,
        db.presetRegex, char.customscript, char.triggerscript, rules])
}

function displayState(char: character, chat: Chat, rules = displayRules(char, chat)) {
    return rules + JSON.stringify([chat.scriptstate, getDatabase().globalChatVariables])
}

// The core renders only committed outputs. Reopening a room builds the other
// rows as text, never by replaying side-effecting scripts over chat history.
export function createChatDisplay() {
    const recent = new Map<string, Rendered>()
    let revision = $state(0)
    let stopWatching: (() => void) | undefined
    let frame: HTMLIFrameElement | undefined
    let screen: HTMLElement | null = null
    const doc = document.implementation.createHTMLDocument('')

    function paint() {
        const body = frame?.contentDocument?.body
        if (body) body.replaceChildren(...(screen ? [body.ownerDocument.importNode(screen, true)] : []))
    }

    function publish(next: HTMLElement | null) {
        if (screen === next || (next && screen?.isEqualNode(next))) return
        screen = next
        setServerChatScreen(screen)
        const root = document.getElementById('app')
        if (!frame && root && screen) {
            // Never let message markup load resources or run code in the core.
            frame = document.createElement('iframe')
            frame.setAttribute('sandbox', 'allow-same-origin')
            frame.srcdoc = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><body></body>`
            frame.addEventListener('load', paint)
            root.appendChild(frame)
        } else if (frame?.contentDocument?.URL === 'about:srcdoc') paint()
    }

    function show(char: character, chat: Chat) {
        const view = doc.createElement('div')
        view.className = 'default-chat-screen'
        const end = chat.message.length
        const start = Math.max(0, end - getInitialChatLoadPages(getDatabase()))
        const state = recent.size ? displayState(char, chat) : undefined
        for (let i = end - 1; i >= start; i--) {
            const msg = chat.message[i]
            if (msg.isComment) continue
            const row = doc.createElement('div')
            row.className = 'chat-message-container'
            const el = doc.createElement('div')
            el.className = 'risu-chat'
            el.dataset.chatIndex = String(i)
            el.dataset.chatId = msg.chatId ?? ''
            const text = doc.createElement('span')
            text.className = 'text chat-width chattext prose minw-0'
            const cached = msg.chatId && recent.get(msg.chatId)
            if (cached && cached.chaId === char.chaId && cached.chatId === chat.id && cached.index === i &&
                cached.text === msg.data && cached.swipe === (msg.swipeId ?? 0) && cached.state === state) {
                text.innerHTML = cached.html
            } else text.textContent = msg.data
            el.appendChild(text)
            row.appendChild(el)
            view.appendChild(row)
        }
        publish(view)
    }

    function freeze() {
        stopWatching?.()
        stopWatching = undefined
    }

    function watch(target: ActiveChat | null) {
        freeze()
        if (!target) return publish(null)
        stopWatching = $effect.root(() => {
            $effect(() => {
                void revision
                const found = resolveActiveChat(getDatabase().characters, target)
                const chat = found?.char.chats[found.chatIdx]
                if (found && chat && !chat._placeholder) show(found.char, chat)
                else untrack(() => publish(null))
            })
        })
    }

    async function render(target: ActiveChat, messageId: string, signal: AbortSignal) {
        const found = resolveActiveChat(getDatabase().characters, target)
        if (!found || found.char.chatPage !== found.chatIdx) return
        const { char, chatIdx } = found
        const chat = char.chats[chatIdx]
        const index = chat.message.findIndex(m => m.chatId === messageId)
        const msg = chat.message[index]
        if (!msg || msg.role !== 'char' || msg.isComment || msg.disabled || chat.isStreaming) return
        const text = msg.data
        const swipe = msg.swipeId ?? 0
        const cbsConditions = { firstmsg: false, chatRole: msg.role }
        const initialRules = displayRules(char, chat)
        const data = risuChatParser(text, { chara: char.name, chatID: index, rmVar: true, visualize: true, cbsConditions })
        show(char, chat)
        let scripts: { input: string; output: string } | undefined
        const html = await ParseMarkdown(data, createSimpleCharacter(char), 'normal', index, cbsConditions, {
            signal, capture: (input, output) => { scripts = { input, output } },
        })
        signal.throwIfAborted()
        const live = resolveActiveChat(getDatabase().characters, target)
        const latest = live?.char.chats[live.chatIdx]
        const current = latest?.message[index]
        if (!scripts || !live || !latest || current?.chatId !== messageId || current.data !== text || (current.swipeId ?? 0) !== swipe) return
        // Never label a previous render with rules installed during an async hook.
        if (initialRules !== displayRules(live.char, latest)) {
            recent.delete(messageId)
            show(live.char, latest)
            return
        }
        recent.delete(messageId)
        recent.set(messageId, { chaId: target.chaId, chatId: target.chatId, messageId, index, text, swipe,
            ...scripts, html, state: displayState(live.char, latest, initialRules) })
        if (recent.size > MAX_RECENT_OUTPUTS) recent.delete(recent.keys().next().value!)
        show(live.char, latest)
    }

    function lookup(target: DisplayTarget, input: string): string | null {
        const cached = recent.get(target.messageId)
        if (!cached || cached.chaId !== target.chaId || cached.chatId !== target.chatId ||
            cached.index !== target.index || cached.text !== target.text || cached.swipe !== target.swipe ||
            cached.input !== input) return null
        const found = resolveActiveChat(getDatabase().characters, target)
        const chat = found?.char.chats[found.chatIdx]
        const current = chat?.message[target.index]
        if (!found || !chat || current?.chatId !== target.messageId || current.data !== target.text ||
            (current.swipeId ?? 0) !== target.swipe || displayState(found.char, chat) !== cached.state) return null
        return cached.output
    }

    function dispose() {
        freeze()
        publish(null)
        frame?.remove()
        recent.clear()
    }

    function invalidate() {
        if (!recent.size) return
        recent.clear()
        revision++
    }

    return { watch, freeze, render, lookup, invalidate, dispose }
}
