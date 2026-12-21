import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { beginPluginWork, isPluginWorking } from './pluginWork'

beforeEach(() => {
    vi.useFakeTimers()
    vi.advanceTimersByTime(60 * 60_000)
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
