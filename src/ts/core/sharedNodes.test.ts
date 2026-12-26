import { expect, test } from 'vitest'
import { DomMirror, type DomBatch } from 'src/ts/plugins/apiV3/domSync'
import { packBatch, unpackBatch } from './sharedNodes'
import { ReceivedTexts, SentTexts } from './sharedTexts'

const wire = <T>(v: T): T => JSON.parse(JSON.stringify(v))

/** Every batch of a real page copy, sent packed and compared with the original. */
function page() {
    const doc = document.implementation.createHTMLDocument('')
    const sent = new SentTexts(), received = new ReceivedTexts()
    let last = { plain: 0, packed: 0 }
    const deliver = (batch: DomBatch) => {
        const plain = wire(batch), packed = wire(packBatch(batch, sent))
        expect(batch).toEqual(plain)
        expect(unpackBatch(packed, received)).toEqual(plain)
        last = { plain: JSON.stringify(plain).length, packed: JSON.stringify(packed).length }
    }
    const mirror = new DomMirror({
        doc, prefix: 'pabc_', send: deliver, styleText: false, sanitize: false, flushDelayMs: 1,
        shadowOf: (el) => el.shadowRoot,
    })
    deliver(mirror.snapshot())
    mirror.start()
    const flush = () => { last = { plain: 0, packed: 0 }; mirror.flush(); return last }
    return { doc, flush, sent, received }
}
const message = (i: number, text = 'text ' + i) =>
    `<div class="message" i="1" data-index="${i}"><p style="color: red">${text}</p><svg viewBox="0 0 1 1"><path d="M0"></path></svg><p>${'line '.repeat(60)}${i}</p></div>`

test('a redrawn list costs little, and one changed message costs itself', () => {
    const { doc, flush } = page()
    const draw = (change = -1) => {
        doc.body.innerHTML = '<main>' + Array.from({ length: 30 }, (_, i) => message(i, i === change ? 'changed' : undefined)).join('') + '</main>'
        return flush()
    }
    draw()
    const list = doc.querySelector('main')!
    list.innerHTML = list.innerHTML
    flush()
    list.innerHTML = list.innerHTML
    const again = flush()
    expect(again.packed).toBeLessThan(again.plain / 10)
    list.innerHTML = Array.from({ length: 30 }, (_, i) => message(i, i === 29 ? 'changed' : undefined)).join('')
    expect(flush().packed).toBeLessThan(again.packed + 1000)
})

test('a container too large to repeat is taken apart, moved nodes stay references', () => {
    const { doc, flush } = page()
    doc.body.innerHTML = '<main>' + Array.from({ length: 200 }, (_, i) => message(i)).join('') + '</main>'
    flush()
    const kept = doc.querySelector('[data-index="3"]')!
    const fresh = doc.createElement('section')
    fresh.innerHTML = message(500)
    fresh.append(kept)
    doc.body.append(fresh)
    flush()
    doc.body.innerHTML = '<main>' + Array.from({ length: 200 }, (_, i) => message(i)).join('') + '</main>'
    const again = flush()
    expect(again.packed).toBeLessThan(again.plain / 5)
})

test('shadow roots, long attributes, removed attributes and text changes arrive unchanged', () => {
    const { doc, flush } = page()
    for (let round = 0; round < 2; round++) {
        const host = doc.createElement('div')
        host.attachShadow({ mode: 'open' }).innerHTML = '<b>in the shadow, long enough to be numbered as a whole element</b>'
        host.append(doc.createElement('i'))
        doc.body.append(host)
        flush()
        host.setAttribute('style', 'x'.repeat(500 + round))
        host.setAttribute('title', '')
        flush()
        host.removeAttribute('style')
        host.append('y'.repeat(400))
        flush()
        host.lastChild!.textContent = 'z'.repeat(400)
        flush()
    }
})

test('starting over in the middle of a batch keeps both sides together', () => {
    const { doc, flush } = page()
    for (let round = 0; round < 3; round++) {
        doc.body.innerHTML = Array.from({ length: 5 }, (_, i) => `<p>${String(i).repeat(1_000_000)}</p>${message(i)}`).join('')
        flush()
        doc.body.innerHTML = Array.from({ length: 5 }, (_, i) => `${message(i)}<p>${String(i + 4).repeat(1_000_000)}</p>`).join('')
        flush()
    }
})

test('a batch that refers to something unknown is refused whole', () => {
    const batch = { seq: 1, ack: 0, ch: [{ i: 'body', c: [{ i: 'p_1', t: { n: 9 } }, { i: 'p_2', x: 'fine' }] }] }
    expect(unpackBatch(batch, new ReceivedTexts())).toBeNull()
})
