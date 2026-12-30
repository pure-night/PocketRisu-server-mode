// Whose turn a plugin's work in the core belongs to.
//
// While a reply is generated, "the current chat" of a plugin's hook is that
// reply's chat. The same plugin's window or button, used meanwhile in another
// chat, must get the chat the user is looking at.

let fromPhone = 0
let jobCalls = 0

// Runs what a tap or key on the phone set off. Counts only until it returns.
export function runFromPhone<T>(run: () => T): T {
    fromPhone++
    try {
        return run()
    } finally {
        fromPhone--
    }
}

export function isFromPhone(): boolean {
    return fromPhone > 0
}

// Counts a plugin's hook that a running reply waits for.
export function beginJobCall(): () => void {
    jobCalls++
    let ended = false
    return () => {
        if (ended) return
        ended = true
        jobCalls--
    }
}

export function isJobCallPending(): boolean {
    return jobCalls > 0
}
