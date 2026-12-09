/* Analyser - module worker for the streamed TIFF decoder (lib/tiff-strips.ts).

   One job = one strip: its compressed bytes (transferred, or a Blob slice of the
   file for a strip too big to read up front) plus a StripJob. Answers with that
   strip's per-band partial sums, transferred back. Stateless; renderers/tiff.ts
   keeps a small pool of these and merges the results. */
import { stripBands } from './tiff-strips.js';
self.addEventListener('message', async (e) => {
    const { id, src, job } = e.data || {};
    try {
        const r = await stripBands(src, job);
        self.postMessage({ id, b0: r.b0, sums: r.sums, counts: r.counts }, [r.sums.buffer, r.counts.buffer]);
    }
    catch (err) {
        self.postMessage({ id, error: (err && err.message) || String(err) });
    }
});
//# sourceMappingURL=tiff-worker.js.map