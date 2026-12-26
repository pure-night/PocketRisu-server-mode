let asked = false
let leaving = false
let held = false

// OK below already confirms leaving, so skip the "leave this page?" question of
// preload.ts. Listeners run in the order they were added, hence at import.
window.addEventListener('beforeunload', (e) => {
    if (leaving) e.stopImmediatePropagation()
})

// The update popup replaces the files itself and offers the refresh when it is done.
export function holdReloadQuestion(hold: boolean) {
    held = hold
}

// A page opened before a server update asks for files that no longer exist, and
// every attempt fails anew (each code block, each redraw). Ask only once: one
// native dialog per failure left no moment to refresh between them.
export function askReloadOnce(reload: () => void = () => location.reload()) {
    if (asked || held) return
    asked = true
    const ask = () => {
        // Browsers may answer "cancel" by themselves in a background tab.
        if (document.hidden) {
            document.addEventListener('visibilitychange', ask, { once: true })
            return
        }
        if (!confirm("The server has been updated or the network connection has been lost. Press OK to refresh the page.")) return
        leaving = true
        reload()
    }
    ask()
}
