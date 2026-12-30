import fc from 'fast-check'
import { writable } from 'svelte/store'
import { beforeEach, expect, test, vi } from 'vitest'
import { DBState } from '../../stores.svelte'
import { getChatVar, getChatVarOf, getGlobalChatVar, setChatVar, setChatVarOf } from '../chatVar.svelte'
import { toggleSource } from '../toggleSource'
import { resetChatVariables } from './cbs/lib'

//#region module mocks

vi.mock(
  import('../../storage/database.svelte'),
  () =>
    ({
      appVer: '1234.5.67',
      getCurrentCharacter: () => ({}),
      getCurrentChat: () => ({}),
      getDatabase: () => ({}),
    } as typeof import('../../storage/database.svelte'))
)

vi.mock(import('../../globalApi.svelte'), () => ({
  aiWatermarkingLawApplies: () => false,
  getFileSrc: () => Promise.resolve(''),
}))

vi.mock(import('../../stores.svelte'), () => {
  return {
    DBState: {
      db: {
        characters: [
          {
            chatPage: 0,
            chats: [
              {
                scriptstate: {},
              },
            ],
            defaultVariables: '',
          },
        ],
        globalChatVariables: {},
        templateDefaultVariables: '',
      },
    },
    selIdState: {
      selId: 0,
    },
    selectedCharID: writable(0),
  } as typeof import('../../stores.svelte')
})

//#endregion

const anyValidDefaultVarKey = fc.string({ minLength: 1, unit: 'grapheme' }).filter((s) => !/[=\n]/.test(s))
const anyValidDefaultVarValue = fc
  .anything()
  .map(JSON.stringify)
  .filter((s) => s !== undefined && !/[=\n]/.test(s))

beforeEach(() => {
  vi.resetAllMocks()
  resetChatVariables()
})

test('can get a character default variable', () => {
  fc.assert(
    fc.property(anyValidDefaultVarKey, anyValidDefaultVarValue, (key, value) => {
      DBState.db.characters[0].defaultVariables = `${key}=${value}`
      expect(getChatVar(key)).toBe(value)
    })
  )
})

test('can get a template default variable', () => {
  fc.assert(
    fc.property(anyValidDefaultVarKey, anyValidDefaultVarValue, (key, value) => {
      DBState.db.templateDefaultVariables = `${key}=${value}`
      expect(getChatVar(key)).toBe(value)
    })
  )
})

test('can set and get a chat variable', () => {
  fc.assert(
    fc.property(
      fc.string({ unit: 'grapheme' }),
      fc
        .anything()
        .filter((v) => v !== undefined)
        .map(JSON.stringify),
      (key, value) => {
        setChatVar(key, value)
        expect(getChatVar(key)).toBe(value)
      }
    )
  )
})

test('can set a chat variable over its default value', () => {
  DBState.db.characters[0].defaultVariables = 'char=default'
  DBState.db.templateDefaultVariables = 'template=default'

  setChatVar('char', 'overridden')
  setChatVar('template', 'overridden')

  expect(getChatVar('char')).toBe('overridden')
  expect(getChatVar('template')).toBe('overridden')
})

test('can set and get a variable of a chat that is not open', () => {
  DBState.db.characters[0].defaultVariables = 'shared=open default'
  DBState.db.templateDefaultVariables = 'template=default'
  const other = { scriptstate: {} } as never

  expect(setChatVarOf(other, 'picked', 'A')).toBe(true)
  expect(setChatVarOf(other, 'picked', 'A')).toBe(false)

  expect(getChatVarOf(other, 'picked')).toBe('A')
  expect(getChatVar('picked')).toBe('null')
  expect(getChatVarOf(other, 'shared', 'shared=other default')).toBe('other default')
  expect(getChatVarOf(other, 'template')).toBe('default')
})

test('can get a global chat variable', () => {
  fc.assert(
    fc.property(
      fc.string({ unit: 'grapheme' }),
      fc
        .anything()
        .filter((v) => v !== undefined)
        .map(JSON.stringify),
      (key, value) => {
        DBState.db.globalChatVariables[`toggle_${key}`] = value

        expect(getGlobalChatVar(`toggle_${key}`)).toBe(value)
      }
    )
  )
})

test('returns "null" for undefined variables', () => {
  fc.assert(
    fc.property(fc.string({ unit: 'grapheme' }), (key) => {
      expect(getChatVar(key)).toBe('null')
      expect(getGlobalChatVar(`toggle_${key}`)).toBe('null')
    })
  )
})

test('a switch or select nobody touched reads as 0, a text toggle and an unknown one as null', () => {
  const db = DBState.db as any
  db.customPromptTemplateToggle = 'switch=Switch\npick=Pick=select=a,b\nname=Name=text\nlong=Long=textarea\nbox=Box=group\nin=Inside\nbox=Box=groupEnd'
  toggleSource.modules = () => '\nmod=From a module\n'
  db.characters[0].customModuleToggle = 'chara=From a character'
  try {
    for (const key of ['switch', 'pick', 'in', 'mod', 'chara']) expect(getGlobalChatVar(`toggle_${key}`), key).toBe('0')
    for (const key of ['name', 'long', 'box', 'unknown']) expect(getGlobalChatVar(`toggle_${key}`), key).toBe('null')
    // Same name outside the toggles, and values that were set.
    expect(getGlobalChatVar('switch')).toBe('null')
    db.globalChatVariables['toggle_switch'] = '1'
    expect(getGlobalChatVar('toggle_switch')).toBe('1')
    expect(Object.keys(db.globalChatVariables)).toEqual(['toggle_switch'])
    // A module that was taken off no longer defines its toggles.
    toggleSource.modules = () => ''
    expect(getGlobalChatVar('toggle_mod')).toBe('null')
  } finally {
    toggleSource.modules = () => ''
    delete db.customPromptTemplateToggle
    delete db.characters[0].customModuleToggle
  }
})
