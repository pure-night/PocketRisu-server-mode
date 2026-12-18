// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mount, unmount } from 'svelte'
import { popupStore } from 'src/ts/stores.svelte'
import PopupTestHost from './PopupTestHost.svelte'

let host: ReturnType<typeof mount>

const wait = () => new Promise((r) => setTimeout(r, 40))
const click = (selector: string) =>
    document.querySelector(selector)!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
const tap = async (selector: string) => {
    click(selector)
    await wait()
}
const shown = () => document.querySelector('#popup')?.textContent?.trim() ?? null

beforeEach(() => {
    host = mount(PopupTestHost, { target: document.body })
})
afterEach(async () => {
    await unmount(host)
    popupStore.children = null
    popupStore.openId = 0
    document.body.replaceChildren()
})

describe('message menu popup', () => {
    it('toggles with its button and closes on a tap outside', async () => {
        await tap('#a button')
        expect(shown()).toBe('menu a')
        await tap('#a button')
        expect(shown()).toBeNull()
        await tap('#a button')
        expect(shown()).toBe('menu a')
        await tap('#outside')
        expect(shown()).toBeNull()
    })

    it('opens again on the first tap after a tap outside closed it', async () => {
        await tap('#a button')
        await tap('#outside')
        await tap('#a button')
        expect(shown()).toBe('menu a')
    })

    it('switches to another message menu and keeps it open', async () => {
        await tap('#a button')
        await tap('#b button')
        expect(shown()).toBe('menu b')
    })

    it('still opens after two taps came in together', async () => {
        // Both taps are handled before the popup of the first one is set up.
        click('#a button')
        click('#a button')
        await wait()
        expect(shown()).toBeNull()
        await tap('#a button')
        expect(shown()).toBe('menu a')
        await tap('#outside')
        await tap('#a button')
        expect(shown()).toBe('menu a')
    })
})
