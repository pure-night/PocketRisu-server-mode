// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { createRawSnippet, flushSync, mount, unmount, type Component } from 'svelte'
import { writable } from 'svelte/store'
import ShAlertDialog from './ShAlertDialog.svelte'
import ShDialog from './ShDialog.svelte'
import ShLoadingDialog from './ShLoadingDialog.svelte'

// A browser reports an endless CSS animation on every dialog layer unless the
// element's own style turns animations off.
const original = (HTMLElement.prototype as any).getAnimations
beforeEach(() => {
    ;(HTMLElement.prototype as any).getAnimations = function (this: HTMLElement) {
        const off = /animation:\s*none\s*!important/.test(this.getAttribute('style') ?? '')
        return off ? [] : [{ finished: new Promise(() => {}), pending: false, playState: 'running' }]
    }
})
afterEach(() => {
    ;(HTMLElement.prototype as any).getAnimations = original
    document.body.innerHTML = ''
})

for (const [name, component] of [
    ['ShAlertDialog', ShAlertDialog],
    ['ShDialog', ShDialog],
    ['ShLoadingDialog', ShLoadingDialog],
] as [string, Component<any>][]) {
    test(`${name} leaves the screen when closed under an endless animation`, async () => {
        const open = writable(true)
        let isOpen = true
        open.subscribe((value) => { isOpen = value })
        const { createSubscriber } = await import('svelte/reactivity')
        const track = createSubscriber((update) => open.subscribe(update))
        const mounted = mount(component, {
            target: document.body,
            props: {
                get open() { track(); return isOpen },
                set open(value: boolean) { open.set(value) },
                message: 'BODY',
                children: createRawSnippet(() => ({ render: () => '<p>BODY</p>' })),
            },
        })
        const layers = () => document.querySelectorAll('[data-dialog-content], [data-dialog-overlay], [data-alert-dialog-content], [data-alert-dialog-overlay]')
        await vi.waitFor(() => expect(layers().length).toBe(2))
        await new Promise((r) => setTimeout(r, 60))

        flushSync(() => open.set(false))
        await vi.waitFor(() => expect(layers().length).toBe(0))
        await unmount(mounted)
    })
}
