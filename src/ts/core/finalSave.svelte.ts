import { tick } from 'svelte'
import { deepTouch } from '../gui/deepTouch.svelte'

// The normal save effect ignores the running chat. Watch the slot (including
// replacements by setChatToIndex) until autosave takes over in the same turn.
export async function saveFinalChat(read: () => unknown, save: () => Promise<void>, release: () => void) {
    let changed = false
    const stop = $effect.root(() => {
        $effect(() => {
            deepTouch(read())
            changed = true
        })
    })
    try {
        await tick()
        for (let attempt = 0; attempt < 3; attempt++) {
            changed = false
            await save()
            await tick()
            if (!changed) {
                release()
                return
            }
        }
        throw new Error('Chat kept changing during final save')
    } finally {
        stop()
    }
}
