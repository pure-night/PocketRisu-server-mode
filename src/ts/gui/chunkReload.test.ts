import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

describe('askReloadOnce', () => {
    let hidden = false
    let moduleListeners: [string, EventListener][] = []
    let confirmMock: ReturnType<typeof vi.fn>
    let askReloadOnce: typeof import('./chunkReload').askReloadOnce
    let holdReloadQuestion: typeof import('./chunkReload').holdReloadQuestion

    beforeEach(async () => {
        hidden = false
        vi.resetModules()
        vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden)
        confirmMock = vi.fn(() => true)
        vi.stubGlobal('confirm', confirmMock)
        // Each test loads the module anew; drop the listener it adds afterwards.
        const added = vi.spyOn(window, 'addEventListener')
        ;({ askReloadOnce, holdReloadQuestion } = await import('./chunkReload'))
        moduleListeners = added.mock.calls.map(([type, fn]) => [type, fn] as [string, EventListener])
        added.mockRestore()
    })
    afterEach(() => {
        for (const [type, fn] of moduleListeners) window.removeEventListener(type, fn)
        vi.unstubAllGlobals()
        vi.restoreAllMocks()
    })

    test('many failures ask once, and OK reloads', () => {
        const reload = vi.fn()
        for (let i = 0; i < 5; i++) askReloadOnce(reload)
        expect(confirmMock).toHaveBeenCalledTimes(1)
        expect(reload).toHaveBeenCalledTimes(1)
    })

    test('cancel keeps the page and is not asked again', () => {
        confirmMock.mockReturnValue(false)
        const reload = vi.fn()
        for (let i = 0; i < 5; i++) askReloadOnce(reload)
        expect(confirmMock).toHaveBeenCalledTimes(1)
        expect(reload).not.toHaveBeenCalled()
    })

    test('in the background it waits until the page is shown', () => {
        hidden = true
        const reload = vi.fn()
        askReloadOnce(reload)
        expect(confirmMock).not.toHaveBeenCalled()
        hidden = false
        document.dispatchEvent(new Event('visibilitychange'))
        expect(confirmMock).toHaveBeenCalledTimes(1)
        expect(reload).toHaveBeenCalledTimes(1)
    })

    test('stays quiet while the update popup is at work, and asks again after', () => {
        const reload = vi.fn()
        holdReloadQuestion(true)
        askReloadOnce(reload)
        expect(confirmMock).not.toHaveBeenCalled()
        holdReloadQuestion(false)
        askReloadOnce(reload)
        expect(confirmMock).toHaveBeenCalledTimes(1)
    })

    test('cancel keeps the leave question', () => {
        const leaveQuestion = vi.fn()
        window.addEventListener('beforeunload', leaveQuestion)
        confirmMock.mockReturnValue(false)
        askReloadOnce(vi.fn())
        window.dispatchEvent(new Event('beforeunload'))
        expect(leaveQuestion).toHaveBeenCalledTimes(1)
        window.removeEventListener('beforeunload', leaveQuestion)
    })

    test('OK skips the leave question', () => {
        const leaveQuestion = vi.fn()
        window.addEventListener('beforeunload', leaveQuestion)
        askReloadOnce(vi.fn())
        window.dispatchEvent(new Event('beforeunload'))
        expect(leaveQuestion).not.toHaveBeenCalled()
        window.removeEventListener('beforeunload', leaveQuestion)
    })
})
