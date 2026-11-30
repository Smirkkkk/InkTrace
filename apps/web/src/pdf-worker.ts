/**
 * pdf.js's worker, with what older WebKit lacks added first (see stream-iter.ts).
 * The legacy build carries the rest of the newer functions it uses.
 */
import './stream-iter'
import 'pdfjs-dist/legacy/build/pdf.worker.mjs'
