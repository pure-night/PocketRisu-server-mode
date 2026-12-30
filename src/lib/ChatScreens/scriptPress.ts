// A script button (risu-btn / risu-trigger) can add the user's message. The
// message list then moves to it, wherever the page was scrolled.
const WAIT_MS = 60_000 // the script may ask something first

let pressed = { chatId: '', at: 0 }

export function noteScriptPress(chatId: string | undefined) {
    pressed = { chatId: chatId ?? '', at: Date.now() }
}

/** True once for the first message added to this chat after a press. */
export function takeScriptPress(chatId: string | null) {
    if (!chatId || pressed.chatId !== chatId) return false
    const recent = Date.now() - pressed.at < WAIT_MS
    pressed = { chatId: '', at: 0 }
    return recent
}
