// Recent drawings kept on the device (IndexedDB) so they can be reopened offline on site.
const DB = 'dwg-viewer', STORE = 'files', MAX_FILES = 12;
let dbp = null;
function db() {
  if (!dbp) dbp = new Promise((res, rej) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE, { keyPath: 'name' });
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  return dbp;
}
function tx(mode, fn) {
  return db().then((d) => new Promise((res, rej) => {
    const t = d.transaction(STORE, mode), s = t.objectStore(STORE);
    let out; const r = fn(s); if (r) r.onsuccess = () => (out = r.result);
    t.oncomplete = () => res(out); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error);
  }));
}
export async function saveFile(name, data) {
  await tx('readwrite', (s) => s.put({ name, data, size: data.byteLength, date: Date.now() }));
  const all = await listFiles();
  for (const f of all.slice(MAX_FILES)) await deleteFile(f.name);
}
export async function listFiles() {
  const all = await tx('readonly', (s) => s.getAll());
  return (all || []).map(({ name, size, date }) => ({ name, size, date })).sort((a, b) => b.date - a.date);
}
export const getFile = (name) => tx('readonly', (s) => s.get(name));
export const deleteFile = (name) => tx('readwrite', (s) => s.delete(name));
export async function touchFile(name) {
  const f = await getFile(name); if (f) { f.date = Date.now(); await tx('readwrite', (s) => s.put(f)); }
}
export function requestPersistence() { navigator.storage?.persist?.().catch(() => {}); }
