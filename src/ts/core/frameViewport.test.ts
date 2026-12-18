import { describe, expect, test } from 'vitest'
import type { DomBatch } from 'src/ts/plugins/apiV3/domSync'
import { fixBatchUnits, fixViewportUnits } from './frameViewport'

const vh = (n: string) => `calc(var(--pui-vh,1vh)*${n})`

describe('fixViewportUnits', () => {
    test('height units follow the frame height, others stay', () => {
        expect(fixViewportUnits('.a{min-height:100vh;width:50vw;margin:-2.5vh 0 .5dvh}'))
            .toBe(`.a{min-height:${vh('100')};width:50vw;margin:${vh('-2.5')} 0 ${vh('.5')}}`)
        expect(fixViewportUnits('height:calc(100svh - 20px);top:10LVH')).toBe(`height:calc(${vh('100')} - 20px);top:${vh('10')}`)
        expect(fixViewportUnits('width:80vmin;height:min(90vh,5vmax)'))
            .toBe(`width:calc(min(1vw,var(--pui-vh,1vh))*80);height:min(${vh('90')},calc(max(1vw,var(--pui-vh,1vh))*5))`)
    })

    test('names, strings, addresses, comments and preludes are left alone', () => {
        for (const css of [
            '.h-100vh{color:red}',
            '@media (min-height:50vh) {.a{color:red}}',
            '.a{content:"100vh";background:url(x?100vh)}/* 100vh */',
            '.a{--my-10vh:1px}',
        ]) expect(fixViewportUnits(css)).toBe(css)
        expect(fixViewportUnits('.h-\\[100vh\\]{height:100vh}')).toBe(`.h-\\[100vh\\]{height:${vh('100')}}`)
        expect(fixViewportUnits('.max-h-\\[calc\\(100vh-20px\\)\\],.b{max-height:calc(100vh - 20px)}'))
            .toBe(`.max-h-\\[calc\\(100vh-20px\\)\\],.b{max-height:calc(${vh('100')} - 20px)}`)
    })
})

test('a batch is changed in its styles only', () => {
    const style = document.createElement('style')
    const text = document.createTextNode('')
    style.appendChild(text)
    const p = document.createElement('p')
    const said = document.createTextNode('')
    p.appendChild(said)
    const nodeOf = new Map<string, Node>([['s', style], ['t', text], ['p', p], ['w', said]])
    const batch: DomBatch = {
        seq: 1,
        ack: 0,
        ch: [
            { i: 's', c: [{ i: '1', x: 'a{top:1vh}' }] },
            { i: 'p', c: [{ i: '2', n: 'div', a: { style: 'height:100vh', title: '100vh' }, c: [{ i: '3', x: '100vh' }, { i: '4', n: 'style', c: [{ i: '5', x: 'a{top:2vh}' }] }], s: { i: '6', c: [{ i: '7', n: 'style', c: [{ i: '8', x: 'a{top:3vh}' }] }] } }] },
        ],
        at: [{ i: 'p', a: { style: 'top:4vh', title: '4vh' } }, { i: 'p', a: { style: null } }],
        tx: [{ i: 't', x: 'a{top:5vh}' }, { i: 'w', x: '5vh' }],
        sr: [{ i: 'p', s: { i: '9', c: [{ i: '10', n: 'style', c: [{ i: '11', x: 'a{top:6vh}' }] }] } }],
    }
    fixBatchUnits(batch, nodeOf)
    expect(batch).toEqual({
        seq: 1,
        ack: 0,
        ch: [
            { i: 's', c: [{ i: '1', x: `a{top:${vh('1')}}` }] },
            { i: 'p', c: [{ i: '2', n: 'div', a: { style: `height:${vh('100')}`, title: '100vh' }, c: [{ i: '3', x: '100vh' }, { i: '4', n: 'style', c: [{ i: '5', x: `a{top:${vh('2')}}` }] }], s: { i: '6', c: [{ i: '7', n: 'style', c: [{ i: '8', x: `a{top:${vh('3')}}` }] }] } }] },
        ],
        at: [{ i: 'p', a: { style: `top:${vh('4')}`, title: '4vh' } }, { i: 'p', a: { style: null } }],
        tx: [{ i: 't', x: `a{top:${vh('5')}}` }, { i: 'w', x: '5vh' }],
        sr: [{ i: 'p', s: { i: '9', c: [{ i: '10', n: 'style', c: [{ i: '11', x: `a{top:${vh('6')}}` }] }] } }],
    })
})
