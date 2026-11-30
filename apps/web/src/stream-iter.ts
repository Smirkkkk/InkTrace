/**
 * `for await (const chunk of stream)` on a ReadableStream: pdf.js reads page
 * text and inflates data this way, and Safari / WebKit before 26 (the desktop
 * app's window on macOS 15) cannot. Adds it where it is missing; nothing
 * changes in browsers that have it.
 */
type Reader = ReadableStreamDefaultReader<unknown>

const proto = (globalThis as unknown as { ReadableStream?: { prototype: Record<PropertyKey, unknown> } }).ReadableStream?.prototype
if (proto && !proto[Symbol.asyncIterator]) {
  const values = function (this: ReadableStream<unknown>, opts?: { preventCancel?: boolean }) {
    const reader: Reader = this.getReader()
    const done = () => {
      try {
        reader.releaseLock()
      } catch {
        // already released
      }
    }
    return {
      async next() {
        try {
          const r = await reader.read()
          if (r.done) done()
          return r
        } catch (err) {
          done()
          throw err
        }
      },
      async return(value?: unknown) {
        if (!opts?.preventCancel) await reader.cancel(value).catch(() => {})
        done()
        return { done: true as const, value }
      },
      [Symbol.asyncIterator]() {
        return this
      },
    }
  }
  Object.defineProperty(proto, 'values', { value: values, writable: true, configurable: true })
  Object.defineProperty(proto, Symbol.asyncIterator, { value: values, writable: true, configurable: true })
}
export {}
