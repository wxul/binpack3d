// Runs binpack3d off the main thread so large packing jobs don't freeze the UI.
// This file is copied to the site root by `build:example`, next to the copied
// `dist/` build output, hence the relative import.
import { pack } from './dist/index.js';

self.addEventListener('message', (event) => {
  const { id, input } = event.data;
  try {
    const result = pack(input);
    self.postMessage({ id, ok: true, result });
  } catch (err) {
    self.postMessage({
      id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
});
