// Decides what a sync keeps, adds and deletes. Inlined into ui.html by build.js.

// old: the remote .figstyle.json. produced: screen/modal files from this scan.
// skipped: unticked node ids. unscanned: screens left out of this scan. keep: unticked deletions.
function planSync({ old, source, syncedPageIds, produced, components, skipped, unscanned, keep, overrides }) {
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
    files[f.path] = { kind: f.kind, name: f.name, nodeId: f.nodeId, page: f.page, pageId: f.pageId, ...f.notes };
  }

  const allComponents = { ...old.components, ...components };
  const scannedIds = new Set(produced.map((f) => f.nodeId));
  return {
    deletions,
    manifest: {
      source: sameSource ? source : old.source,
      files: Object.fromEntries(Object.keys(files).sort().map((k) => [k, files[k]])),
      components: Object.fromEntries(Object.keys(allComponents).sort().map((k) => [k, allComponents[k]])),
      overrides: { ...old.overrides, ...overrides },
      skipped: [...new Set([...(old.skipped || []).filter((id) => !scannedIds.has(id)), ...skipped])].sort(),
    },
  };
}

const specsOf = (manifest) => Object.entries(manifest.files).filter(([path]) => path.endsWith('.md'));
const label = (text) => String(text).replace(/\s+/g, ' ').replace(/[\[\]]/g, '');
// Drawn by the phone itself, so never built.
const isDeviceChrome = (name) => /status ?bar|home indicator/i.test(name);
const link = (path, text) => `[${label(text)}](${encodeURI(path)})`;
const stateName = (e) => [e.name, [e.title, e.hint].filter(Boolean).join(' · ')].filter(Boolean).join(' — ');

// Screens and modals by page, then by the screen their states belong to.
function buildIndex(manifest) {
  const specs = specsOf(manifest);
  let out = '# Design index\n\nStart with [BUILD.md](BUILD.md). Entries under one `###` heading look like states of one screen.\n';
  const section = (heading, entries) => {
    out += `\n## ${heading}\n`;
    const groups = new Map();
    for (const [path, e] of entries) {
      const key = e.group || path;
      groups.set(key, [...(groups.get(key) || []), [path, e]]);
    }
    for (const members of groups.values()) {
      const first = members[0][1];
      const name = label([first.section, first.title || first.name].filter(Boolean).join(' › '));
      out += `\n### ${name}${members.length > 1 ? ` (${members.length} states)` : ''}\n\n`;
      out += members.map(([path, e]) => `- ${link(path, stateName(e))}`).join('\n') + '\n';
    }
  };
  const screens = specs.filter(([, e]) => e.kind === 'screen');
  for (const page of [...new Set(screens.map(([, e]) => e.page))].sort()) {
    section(page, screens.filter(([, e]) => e.page === page));
  }
  const modals = specs.filter(([, e]) => e.kind === 'modal');
  if (modals.length) section('Modals', modals);
  return out;
}

// Components the exported screens use, directly or inside another component.
function usedComponents(manifest) {
  const all = manifest.components || {};
  const found = new Set();
  const add = (file) => {
    if (found.has(file) || !all[file]) return;
    found.add(file);
    all[file].uses.forEach(add);
  };
  specsOf(manifest).forEach(([, e]) => (e.components || []).forEach(add));
  return [...found].sort().map((file) => [file, all[file]]);
}

function buildComponents(manifest) {
  const used = usedComponents(manifest);
  let out = '# Components\n\nBuild a component after the ones it contains.\n';
  for (const [file, c] of used) {
    const screens = specsOf(manifest).filter(([, e]) => (e.components || []).includes(file));
    const parents = used.filter(([, other]) => other.uses.includes(file));
    out += `\n## ${c.name}\n\n- Spec: ${link(file, file)}\n`;
    if (isDeviceChrome(c.name)) {
      out += '- Do not build: the phone draws this.\n';
      continue;
    }
    if (c.properties.length) out += `- Properties: ${c.properties.join('; ')}\n`;
    if (c.variants.length > 1) out += `- Variants: ${c.variants.join('; ')}\n`;
    if (c.uses.length) out += `- Contains: ${c.uses.map((u) => (manifest.components[u] || { name: u }).name).join(', ')}\n`;
    if (parents.length) out += `- Inside components: ${parents.map(([, p]) => p.name).join(', ')}\n`;
    // Counts per screen group, not one link per state: index.md already lists those.
    const counts = new Map();
    for (const [, e] of screens) {
      const group = label([e.section, e.title || e.name].filter(Boolean).join(' › '));
      counts.set(group, (counts.get(group) || 0) + 1);
    }
    out += `- Used by: ${[...counts].map(([group, n]) => `${group} (${n})`).join(', ') || 'no screen directly'}\n`;
  }
  return used.length ? out : out + '\nNone.\n';
}

function buildFlows(manifest) {
  const specs = specsOf(manifest);
  const byNode = new Map(specs.map(([path, e]) => [e.nodeId, [path, e]]));
  let out = '';
  for (const [path, e] of specs) {
    if (!(e.flows || []).length) continue;
    out += `\n## ${link(path, stateName(e))}\n\n`;
    for (const f of e.flows) {
      const target = byNode.get(f.to);
      const to = target ? link(target[0], stateName(target[1])) : f.toName ? `${f.toName} (not exported)` : '';
      out += `- ${f.trigger} "${f.layer}": ${f.action}${to ? ` → ${to}` : ''}\n`;
    }
  }
  return '# Flows\n\nFrom the Figma prototype. Anything not listed here is undescribed: ask, do not guess.\n' +
    (out || '\nThe prototype has no interactions. Ask the user how the screens connect.\n');
}

function buildWarnings(manifest) {
  const lines = [...specsOf(manifest), ...usedComponents(manifest)]
    .flatMap(([path, e]) => (e.warnings || []).map((w) => `- ${w} (in ${link(path, e.name)})`));
  return `# Export warnings\n\nProblems in the design or the export. Raise them with the user; do not work around them silently.\n\n${lines.join('\n') || 'None.'}\n`;
}

const BUILD = `# Build instructions

If \`figstyle-progress.md\` exists in the project root, this is an update: read
[Updating an earlier build](#updating-an-earlier-build) first. Otherwise follow these steps in order.

1. **Tokens, then components.** Build the values in \`tokens/\`, then every component in
   [components.md](components.md), inner components first. **Stop and ask the user to review.**
2. **Group states.** Screens under one heading in [index.md](index.md) are states of one screen:
   implement them as one. The grouping is automatic, so check the PNGs and split any that differ.
3. **Read [flows.md](flows.md).** If a tap or a state is not described there or in the
   project's AGENTS.md / CLAUDE.md, ask. Don't guess.
   Read [warnings.md](warnings.md) too.
4. **Build one screen group at a time**, reusing the components. Build modals with the screen that opens them.
5. **Check every state.** Screenshot it, compare with its PNG, and record pass or fail in
   \`figstyle-progress.md\` in the project root, outside this folder (a sync overwrites this folder).
6. **Follow the project's own AGENTS.md / CLAUDE.md** for where code goes and how to run and screenshot it.

Done means: every state in index.md is recorded as pass, or as fail with the reason the user accepted.
Then write \`Built from: <commit>\` at the top of \`figstyle-progress.md\`, where the commit is the output
of \`git log -1 --format=%h -- .\` run in this folder.

## Updating an earlier build

Work out what to do yourself; don't ask the user which screens are new or changed. Take the commit
from the \`Built from:\` line, and run both of these in this folder:

- \`git diff --name-status <commit> -- .\` for what changed since that build
- \`git status --short -- .\` for anything not committed yet

Then, using the steps above for how to build and check:

- **New:** a state in index.md that the progress file does not list. Build it.
- **Changed:** its spec or PNG differs. Update the existing code. If only names or wording in the
  spec differ, and the design is the same, leave the code alone.
- **Components, tokens, assets:** apply changes to these first, then check the screens that use them.
  Stop for review only if a component is new or looks different.
- **Removed or renamed:** ask before deleting code.
- **Everything else:** leave it alone.

With no \`Built from:\` line, compare every state in index.md with what is built.
`;

// The files a sync writes besides the specs; a pull request and a ZIP get the same ones.
function rootFiles(manifest) {
  return [
    { path: 'BUILD.md', content: BUILD },
    { path: 'index.md', content: buildIndex(manifest) },
    { path: 'components.md', content: buildComponents(manifest) },
    { path: 'flows.md', content: buildFlows(manifest) },
    { path: 'warnings.md', content: buildWarnings(manifest) },
    { path: '.figstyle.json', content: JSON.stringify(manifest, null, 2) }
  ];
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

if (typeof module !== 'undefined') module.exports = { planSync, buildIndex, rootFiles, buildZip, gitBlobSha };
