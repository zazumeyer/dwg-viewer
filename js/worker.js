// Background worker: parses drawings off the UI thread.
import { parseDrawing, setWasmBinary } from './engine.js';
import { sceneTransferables } from './scene.js';

self.postMessage({ ready: true });
self.onmessage = async (ev) => {
  if (ev.data.wasm) { setWasmBinary(ev.data.wasm); return; }
  const { id, buffer, name } = ev.data;
  try {
    const scene = await parseDrawing(buffer, name, (msg) => self.postMessage({ id, progress: msg }));
    self.postMessage({ id, scene }, sceneTransferables(scene));
  } catch (err) {
    self.postMessage({ id, error: String(err?.message || err) });
  }
};
