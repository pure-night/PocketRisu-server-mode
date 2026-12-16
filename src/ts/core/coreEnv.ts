// Imported first by core.html. The core has no screen and usually runs as a
// background tab, where Chromium never fires requestAnimationFrame — code that
// waits a frame (chat hydration, UI settle points) would hang forever. Run
// frame callbacks on a timer instead.
const FRAME_MS = 16
const handles = new Map<number, ReturnType<typeof setTimeout>>()
let nextHandle = 1

window.requestAnimationFrame = (cb: FrameRequestCallback): number => {
    const handle = nextHandle++
    handles.set(handle, setTimeout(() => {
        handles.delete(handle)
        cb(performance.now())
    }, FRAME_MS))
    return handle
}

window.cancelAnimationFrame = (handle: number): void => {
    const timer = handles.get(handle)
    if (timer !== undefined) {
        clearTimeout(timer)
        handles.delete(handle)
    }
}

export {}
