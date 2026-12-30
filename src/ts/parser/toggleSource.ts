// Set by process/modules and read by chatVar. Those two are part of one import
// cycle, so this file must not import anything.
export const toggleSource = {
    /** Toggle definitions of the enabled modules. */
    modules: (): string => '',
}
