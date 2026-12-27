import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { beginPluginWork, hasPluginRequestSince, isPluginWorking, sincePluginWork } from './pluginWork'

// The module keeps its state between tests, so the clock only goes forward.
let clock = Date.now()
beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(clock += 24 * 60 * 60_000)
})
afterEach(() => { vi.useRealTimers() })

test('a request counts until its response ends, and shortly after', () => {
    expect(isPluginWorking()).toBe(false)
    const end = beginPluginWork('runLLMModel')!
    vi.advanceTimersByTime(10 * 60_000)
    expect(isPluginWorking()).toBe(true)
    end()
    end()
    vi.advanceTimersByTime(59_000)
    expect(isPluginWorking()).toBe(true)
    vi.advanceTimersByTime(1_000)
    expect(isPluginWorking()).toBe(false)
})

test('a response nobody reads to the end does not count forever', () => {
    beginPluginWork('nativeFetch')
    vi.advanceTimersByTime(15 * 60_000)
    expect(isPluginWorking()).toBe(false)
})

test('calls that finish by themselves are not work', () => {
    expect(beginPluginWork('getCharacter')).toBeUndefined()
})

test('a response body the plugin leaves unread counts as ended', () => {
    const at = Date.now()
    const end = beginPluginWork('nativeFetch')!
    end.unread(true)
    vi.advanceTimersByTime(9_000)
    expect(hasPluginRequestSince(at)).toBe(true)
    vi.advanceTimersByTime(1_000)
    expect(hasPluginRequestSince(at)).toBe(false)
    expect(sincePluginWork()).toBe(10_000)
    vi.advanceTimersByTime(50_000)
    expect(isPluginWorking()).toBe(false)
})

test('a body the plugin waits for counts however long it takes, also when read late', () => {
    const at = Date.now()
    const end = beginPluginWork('nativeFetch')!
    end.unread(true)
    end.unread(false)
    vi.advanceTimersByTime(5 * 60_000)
    expect(hasPluginRequestSince(at)).toBe(true)
    end.unread(true)
    vi.advanceTimersByTime(20_000)
    expect(hasPluginRequestSince(at)).toBe(false)
    end.unread(false)
    expect(hasPluginRequestSince(at)).toBe(true)
    end()
    expect(hasPluginRequestSince(at)).toBe(false)
})
