// Decides what a sync keeps, adds and deletes. Inlined into ui.html by build.js.

// old: the remote .figstyle.json. produced: screen/modal files from this scan.
// skipped: unticked node ids. unscanned: screens left out of this scan. keep: unticked deletions.
function planSync({ old, source, syncedPageIds, produced, skipped, unscanned, keep, overrides }) {
  const sameSource = !old.source || old.source === source;
  const synced = new Set(syncedPageIds);
  const scanned = new Map(produced.map((f) => [f.path, f]));
  const files = {};
  const deletions = [];

  for (const [path, entry] of Object.entries(old.files || {})) {
    const next = scanned.get(path);
    const stillThere = next || skipped.has(entry.nodeId) || unscanned.has(entry.nodeId);
    // Only this Figma file's own screens on the pages just scanned may be deleted.
    if (!stillThere && sameSource && synced.has(entry.pageId) && !keep.has(path)) deletions.push(path);
    else files[path] = entry;
  }
  for (const f of produced) {
    if (skipped.has(f.nodeId)) continue;
    files[f.path] = { kind: f.kind, name: f.name, nodeId: f.nodeId, page: f.page, pageId: f.pageId };
  }

  const scannedIds = new Set(produced.map((f) => f.nodeId));
  return {
    deletions,
    manifest: {
      source: sameSource ? source : old.source,
      files: Object.fromEntries(Object.keys(files).sort().map((k) => [k, files[k]])),
      overrides: { ...old.overrides, ...overrides },
      skipped: [...new Set([...(old.skipped || []).filter((id) => !scannedIds.has(id)), ...skipped])].sort(),
    },
  };
}

function buildIndex(manifest) {
  const specs = Object.entries(manifest.files).filter(([path]) => path.endsWith('.md'));
  const line = ([path, e]) => `- [${e.name.replace(/[\[\]]/g, '')}](${encodeURI(path)})`;
  let out = '# Design index\n';
  const screens = specs.filter(([, e]) => e.kind === 'screen');
  for (const page of [...new Set(screens.map(([, e]) => e.page))].sort()) {
    out += `\n## ${page}\n\n${screens.filter(([, e]) => e.page === page).map(line).join('\n')}\n`;
  }
  const modals = specs.filter(([, e]) => e.kind === 'modal');
  if (modals.length) out += `\n## Modals\n\n${modals.map(line).join('\n')}\n`;
  return out;
}

// Git's id for a file. Hand-written because Figma's plugin window has no crypto.subtle.
function gitBlobSha(content) {
  const encoder = new TextEncoder();
  const body = typeof content === 'string' ? encoder.encode(content) : content;
  const header = encoder.encode(`blob ${body.length}\0`);
  const length = header.length + body.length;
  // SHA-1 padding: 0x80, zeros, then the length in bits, to a multiple of 64 bytes.
  const data = new Uint8Array((((length + 8) >> 6) + 1) * 64);
  data.set(header);
  data.set(body, header.length);
  data[length] = 0x80;
  const view = new DataView(data.buffer);
  view.setUint32(data.length - 8, Math.floor(length / 0x20000000));
  view.setUint32(data.length - 4, (length * 8) >>> 0);

  const rotate = (x, n) => (x << n) | (x >>> (32 - n));
  const h = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0];
  const w = new Int32Array(80);
  for (let block = 0; block < data.length; block += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getInt32(block + i * 4);
    for (let i = 16; i < 80; i++) w[i] = rotate(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
    let [a, b, c, d, e] = h;
    for (let i = 0; i < 80; i++) {
      const f = i < 20 ? (b & c) | (~b & d) : i < 40 ? b ^ c ^ d : i < 60 ? (b & c) | (b & d) | (c & d) : b ^ c ^ d;
      const k = i < 20 ? 0x5a827999 : i < 40 ? 0x6ed9eba1 : i < 60 ? 0x8f1bbcdc : 0xca62c1d6;
      const next = (rotate(a, 5) + f + e + k + w[i]) | 0;
      e = d; d = c; c = rotate(b, 30); b = a; a = next;
    }
    [a, b, c, d, e].forEach((v, i) => (h[i] = (h[i] + v) | 0));
  }
  return h.map((v) => (v >>> 0).toString(16).padStart(8, '0')).join('');
}

// Uncompressed ZIP of [{ path, content: string | Uint8Array }]. PNGs barely compress anyway.
function buildZip(entries) {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
    return n >>> 0;
  });
  const crc32 = (bytes) => {
    let c = 0xffffffff;
    for (const b of bytes) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  // [size, value] pairs, little endian.
  const record = (...fields) => {
    const out = new Uint8Array(fields.reduce((sum, [size]) => sum + size, 0));
    const view = new DataView(out.buffer);
    let at = 0;
    for (const [size, value] of fields) {
      if (size === 2) view.setUint16(at, value, true);
      else view.setUint32(at, value, true);
      at += size;
    }
    return out;
  };

  const encoder = new TextEncoder();
  const body = [];
  const directory = [];
  let offset = 0;
  for (const { path, content } of entries) {
    const name = encoder.encode(path);
    const data = typeof content === 'string' ? encoder.encode(content) : content;
    // version, UTF-8 names, stored, time, date (1980-01-01), crc, sizes, name and extra length
    const common = [[2, 20], [2, 0x0800], [2, 0], [2, 0], [2, 0x21], [4, crc32(data)],
      [4, data.length], [4, data.length], [2, name.length], [2, 0]];
    const local = record([4, 0x04034b50], ...common);
    body.push(local, name, data);
    directory.push(record([4, 0x02014b50], [2, 20], ...common, [2, 0], [2, 0], [2, 0], [4, 0], [4, offset]), name);
    offset += local.length + name.length + data.length;
  }
  const directorySize = directory.reduce((sum, part) => sum + part.length, 0);
  const end = record([4, 0x06054b50], [2, 0], [2, 0], [2, entries.length], [2, entries.length],
    [4, directorySize], [4, offset], [2, 0]);

  const parts = [...body, ...directory, end];
  const zip = new Uint8Array(offset + directorySize + end.length);
  parts.reduce((at, part) => (zip.set(part, at), at + part.length), 0);
  return zip;
}

if (typeof module !== 'undefined') module.exports = { planSync, buildIndex, buildZip, gitBlobSha };
