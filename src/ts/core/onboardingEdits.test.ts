import { expect, test, vi } from 'vitest'
import { applyOnboardingAnswers, readFormAnswers } from '../onboarding'
import { setChatVarOf } from '../parser/chatVar.svelte'
import { createChatEditBaseline, diffChatEdits, applyChatEdits } from './chatEdits'

const device = vi.hoisted(() => ({ id: 'c', message: [] } as any))
vi.mock('../stores.svelte', async () => ({
    selectedCharID: (await import('svelte/store')).writable(0),
    DBState: { db: { characters: [{ chatPage: 0, chats: [device] }] } },
}))
vi.mock('../util', () => ({ parseKeyValue: () => [] }))

test.each([false, true])('onboarding keeps variables the core sets meanwhile (existing map %s)', existing => {
    delete device.scriptstate
    delete device.onboardingDone
    if (existing) device.scriptstate = {}
    const core = structuredClone(device)
    const base = createChatEditBaseline(device)
    setChatVarOf(core, 'score', '7')
    const answers = readFormAnswers([{varName: 'name'}] as any)
    applyOnboardingAnswers(device, { ...answers, name: 'Sue' })
    applyChatEdits(core, diffChatEdits(base, device).ops)
    expect(core.onboardingDone).toBe(true)
    expect(core.scriptstate).toEqual({ $score: '7', $name: 'Sue' })
})
