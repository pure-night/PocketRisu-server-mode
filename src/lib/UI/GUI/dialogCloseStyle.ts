// bits-ui keeps a closed dialog mounted until every animation on it has
// finished. CSS from a plugin or theme can put a never-ending one there, and
// the answered dialog then covers the screen for good. Our dialogs have no exit
// animation of their own, so a closed one drops whatever it was given. Inline
// `!important` also wins over an `!important` rule in that CSS.
const CLOSED_STYLE = 'animation: none !important; transition: none !important'

export function dialogCloseStyle(open: boolean): string | undefined {
    return open ? undefined : CLOSED_STYLE
}
