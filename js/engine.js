// Reads a DWG/DXF with libredwg (WebAssembly) and builds the render scene.
// Used inside the background worker, or directly on the page if a worker can't be started.
import { Dwg_File_Type, LibreDwg, createModule } from '../vendor/dist/libredwg-web.js';
import { buildScene } from './scene.js';

let libPromise = null;
let wasmBinary = null; // set when the WASM is embedded (single-file build)
export function setWasmBinary(bytes) { wasmBinary = bytes; }

function loadLib() {
  if (!libPromise) {
    const opts = wasmBinary
      ? { wasmBinary, locateFile: (f) => f }
      : { locateFile: (f) => new URL('../vendor/wasm/' + f, import.meta.url).href };
    libPromise = createModule(opts).then((m) => LibreDwg.createByWasmInstance(m));
    libPromise.catch(() => { libPromise = null; });
  }
  return libPromise;
}

let measureText;
function getMeasure() {
  if (measureText !== undefined) return measureText;
  measureText = null;
  try {
    const ctx = typeof OffscreenCanvas !== 'undefined'
      ? new OffscreenCanvas(8, 8).getContext('2d')
      : document.createElement('canvas').getContext('2d');
    ctx.font = '100px sans-serif';
    measureText = (s) => ctx.measureText(s).width / 100 / 0.72; // width per unit cap-height
  } catch { /* fall back to estimate */ }
  return measureText;
}

export async function parseDrawing(buffer, name, progress = () => {}) {
  progress('Loading DWG engine…');
  let lib;
  try { lib = await loadLib(); } catch (e) {
    throw new Error('Could not load the DWG engine (' + (e?.message || e) + '). Check your connection and reload the page.');
  }
  progress('Reading drawing…');
  const isDxf = /\.dxf$/i.test(name || '');
  let dwg;
  try {
    dwg = lib.dwg_read_data(buffer, isDxf ? Dwg_File_Type.DXF : Dwg_File_Type.DWG);
  } catch (e) {
    libPromise = null; // the engine may be in a bad state after a failure: start fresh next time
    throw new Error(friendly(e, isDxf));
  }
  if (!dwg) throw new Error('This file could not be read. Is it a valid ' + (isDxf ? 'DXF' : 'DWG') + ' file?');
  progress('Converting…');
  let db;
  try { db = lib.convert(dwg); } catch (e) { libPromise = null; throw new Error(friendly(e, isDxf)); }
  finally { try { lib.dwg_free(dwg); } catch { /* ignore */ } }
  progress('Preparing view…');
  const scene = buildScene(db, { measureText: getMeasure() || undefined });
  scene.fileVersion = db.header?.ACADVER || '';
  return scene;
}

function friendly(e, isDxf) {
  const msg = String(e?.message || e);
  if (/memory|OOM|allocation/i.test(msg)) return 'This drawing is too big for the memory available on this device. (' + msg + ')';
  return 'The DWG engine could not read this ' + (isDxf ? 'DXF' : 'DWG') + ' file. (' + msg + ')';
}
