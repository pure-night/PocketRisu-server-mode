// Set by core.html at boot. Shared code checks it for behaviour that must
// differ in the screenless server core (no user to answer a dialog).
// Kept free of imports and side effects so client bundles can import it.
let coreRuntime = false

export function markCoreRuntime(): void {
    coreRuntime = true
}

export function isCoreRuntime(): boolean {
    return coreRuntime
}
