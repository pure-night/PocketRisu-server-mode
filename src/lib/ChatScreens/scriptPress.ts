// A script button (risu-btn / risu-trigger) can add or rewrite messages and
// change variables, which redraws the chat. Messages shrink and grow while they
// are drawn again and the browser then moves the page. From the press on, keep
// the page where it was, or at the user's message if the script wrote one.
const HOLD_MS = 30_000

let hold: { chatId: string, follow: (element: HTMLElement) => void, release: () => void } | null = null

export function holdScrollAfterPress(chatId: string | undefined, button: Element) {
    hold?.release()
    const screen = button.closest<HTMLElement>('.default-chat-screen')
    if (!chatId || !screen) return
    // Distance from the bottom: the screen is a reversed column.
    let wanted = () => pressedAt
    const pressedAt = screen.scrollTop
    const anchor = screen.style.overflowAnchor
    screen.style.overflowAnchor = 'none'

    const apply = () => {
        const top = wanted()
        if (Math.abs(screen.scrollTop - top) > 1) screen.scrollTo({ top, behavior: 'instant' })
    }
    const sizes = new ResizeObserver(apply)
    for (const child of screen.children) sizes.observe(child)
    screen.addEventListener('scroll', apply)
    const gestures = ['pointerdown', 'touchstart', 'wheel', 'keydown'] as const
    const release = () => {
        clearTimeout(timer)
        sizes.disconnect()
        screen.removeEventListener('scroll', apply)
        for (const name of gestures) screen.removeEventListener(name, release)
        screen.style.overflowAnchor = anchor
        if (hold === current) hold = null
    }
    for (const name of gestures) screen.addEventListener(name, release, { passive: true })
    const timer = setTimeout(release, HOLD_MS)
    const current = hold = {
        chatId, release,
        follow: (element: HTMLElement) => {
            wanted = () => element.isConnected
                ? Math.min(0, screen.scrollTop + element.getBoundingClientRect().top - screen.getBoundingClientRect().top)
                : 0
            apply()
        },
    }
}

/** The script wrote the user's message: move to it. */
export function followAfterPress(chatId: string | null, element: HTMLElement | null | undefined) {
    if (hold && element && hold.chatId === chatId) hold.follow(element)
}

/** Something else decides the position now. */
export function releaseScrollHold() {
    hold?.release()
}
