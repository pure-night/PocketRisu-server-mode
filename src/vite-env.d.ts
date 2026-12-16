/// <reference types="svelte" />
/// <reference types="vite/client" />


declare const __APP_VERSION__: string
declare const __SERVER_MODE_BUILD__: number
declare var Buffer: BufferConstructor
declare var safeStructuredClone: <T>(data: T) => T
declare var userScriptFetch: (url: string,arg:RequestInit) => Promise<Response>