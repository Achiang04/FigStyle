const test = require('node:test');
const assert = require('node:assert');
const esbuild = require('esbuild');
const { planSync, buildIndex, buildZip, gitBlobSha } = require('../src/plan.js');

const out = esbuild.buildSync({ entryPoints: ['src/sync.ts'], bundle: true, write: false, format: 'cjs' });
const mod = { exports: {} };
new Function('module', 'exports', out.outputFiles[0].text)(mod, mod.exports);
const { nameResolver, isModalName, relativePosition } = mod.exports;

test('same names get an id suffix, case-insensitively', () => {
  const name = nameResolver([{ id: '1:2', name: 'Home' }, { id: '1:3', name: 'home' }, { id: '1:4', name: 'Cart' }]);
  assert.strictEqual(name('1:2', 'Home'), 'Home-1_2');
  assert.strictEqual(name('1:3', 'home'), 'home-1_3');
  assert.strictEqual(name('1:4', 'Cart'), 'Cart');
  assert.strictEqual(name('9:9', '..'), 'untitled');
});

test('modal names', () => {
  assert.ok(isModalName('Modal/Terms') && isModalName('sheet / Filter') && isModalName('Drawer/Menu'));
  assert.ok(!isModalName('Modal settings screen'));
});

test('position inside a group is measured from the group', () => {
  const node = { x: 30, y: 50, width: 10, height: 10 };
  const group = { type: 'GROUP', x: 20, y: 40, width: 100, height: 100 };
  assert.deepStrictEqual(relativePosition(node, group), { top: 10, left: 10, right: 80, bottom: 80 });
});

const entry = (nodeId, pageId) => ({ nodeId, pageId, page: pageId, name: nodeId, kind: 'screen' });
const old = {
  source: 'App',
  files: {
    'screens/a/kept.md': entry('1', 'a'),
    'screens/a/gone.md': entry('2', 'a'),
    'screens/a/draft.md': entry('3', 'a'),
    'screens/b/other.md': entry('4', 'b'),
  },
};
const run = (extra) => planSync({
  old, source: 'App', syncedPageIds: ['a'], skipped: new Set(['3']), unscanned: new Set(), keep: new Set(), overrides: {},
  produced: [{ path: 'screens/a/kept.md', ...entry('1', 'a') }, { path: 'screens/a/draft.md', ...entry('3', 'a') }],
  ...extra,
});

test('only removed screens on synced pages are deleted', () => {
  const { deletions, manifest } = run();
  assert.deepStrictEqual(deletions, ['screens/a/gone.md']);
  assert.deepStrictEqual(Object.keys(manifest.files), ['screens/a/draft.md', 'screens/a/kept.md', 'screens/b/other.md']);
  assert.deepStrictEqual(manifest.skipped, ['3']);
});

test('unticked deletion and another Figma file delete nothing', () => {
  assert.deepStrictEqual(run({ keep: new Set(['screens/a/gone.md']) }).deletions, []);
  assert.deepStrictEqual(run({ source: 'Other app' }).deletions, []);
});

test('screens in unticked sections are not deleted', () => {
  assert.deepStrictEqual(run({ unscanned: new Set(['2']) }).deletions, []);
});

test('index keeps unsynced pages', () => {
  assert.match(buildIndex(run().manifest), /screens\/b\/other\.md/);
});

test('zip is readable by unzip, text and bytes intact', () => {
  const file = require('node:path').join(require('node:os').tmpdir(), `figstyle-${process.pid}.zip`);
  require('node:fs').writeFileSync(file, buildZip([
    { path: 'design-system/a.md', content: 'héllo' },
    { path: 'design-system/b.png', content: new Uint8Array([137, 80, 0, 255]) },
  ]));
  const { execFileSync } = require('node:child_process');
  execFileSync('unzip', ['-tq', file]);
  assert.strictEqual(execFileSync('unzip', ['-p', file, 'design-system/a.md']).toString(), 'héllo');
  assert.deepStrictEqual([...execFileSync('unzip', ['-p', file, 'design-system/b.png'])], [137, 80, 0, 255]);
  require('node:fs').unlinkSync(file);
});

test('file ids match what git computes', () => {
  const { createHash, randomBytes } = require('node:crypto');
  // Sizes around the 64-byte block boundaries, plus a large binary file.
  for (const size of [0, 1, 45, 46, 47, 48, 55, 56, 63, 64, 65, 300000]) {
    const body = new Uint8Array(randomBytes(size));
    const expected = createHash('sha1').update(`blob ${size}\0`).update(body).digest('hex');
    assert.strictEqual(gitBlobSha(body), expected, `size ${size}`);
  }
  assert.strictEqual(gitBlobSha('hello\n'), 'ce013625030ba8dba906f756967f9e9ca394464a');
});

test('a dimmed frame with a bottom panel is a sheet, a dark screen is not', () => {
  const box = (x, y, width, height) => ({ absoluteBoundingBox: { x, y, width, height } });
  const solid = (opacity) => [{ type: 'SOLID', opacity, color: { r: 0, g: 0, b: 0 } }];
  const screen = (...children) => ({ ...box(0, 0, 390, 844), fills: solid(1), children });
  const dim = { ...box(0, 0, 390, 844), fills: solid(0.6) };
  const sheet = box(0, 544, 390, 300);
  assert.ok(mod.exports.hasSheet(screen(dim, sheet)));
  assert.ok(mod.exports.hasSheet(screen({ ...dim, children: [sheet] })));
  assert.ok(mod.exports.hasSheet(screen(dim, box(20, 300, 350, 240))), 'centred dialog');
  assert.ok(!mod.exports.hasSheet(screen({ ...dim, fills: solid(1) }, sheet)), 'opaque background');
  assert.ok(!mod.exports.hasSheet(screen(sheet, dim)), 'panel under the dim layer');
  assert.ok(!mod.exports.hasSheet(screen(dim)), 'no panel');
});

test('frames group by layout, not by text or repeated rows', () => {
  const { layoutSignature, groupAlike, describeFrames } = mod.exports;
  const text = (name) => ({ type: 'TEXT', name });
  const card = { type: 'INSTANCE', name: 'x', component: { name: 'Card' }, children: [text('a')] };
  const form = [{ type: 'FRAME', name: 'Header', children: [text('t')] }, { type: 'FRAME', name: 'Input', children: [text('i')] },
    { type: 'FRAME', name: 'Help', children: [text('h')] }, { type: 'FRAME', name: 'Button', children: [text('b')] }];
  const frame = (...children) => ({ type: 'FRAME', name: 'F', children });
  const items = [
    frame(...form), frame(...form, text('error')), frame(card, card, card), frame(card),
  ].map((f) => ({ key: 's', name: 'Frame 12', signature: layoutSignature(f) }));
  assert.deepStrictEqual(groupAlike(items), [0, 0, 1, 1]);
  assert.deepStrictEqual(groupAlike([items[0], { ...items[0], key: 'other' }]), [0, 1]);

  // A shared designer name joins frames whose layouts differ, such as an empty state and a full list.
  const named = (name, i) => ({ ...items[i], name });
  assert.deepStrictEqual(groupAlike([named('Home', 0), named('Home', 2), named('Cart', 3)]), [0, 0, 1]);
  assert.deepStrictEqual(groupAlike([named('Home', 0), named('Home', 2), named('Frame 9', 0), named('Cart', 1)]), [0, 0, 0, 0]);
  assert.deepStrictEqual(groupAlike([named('Frame 1', 0), named('Frame 1', 2)]), [0, 1]);

  const t = (value, size = 14) => ({ text: value, size });
  const [first] = describeFrames([
    { section: 's', group: 0, texts: [t('Enter your NPI', 24), t('Help'), t('empty')] },
    { section: 's', group: 0, texts: [t('Enter your NPI', 24), t('Help'), t('error')] },
  ]);
  assert.deepStrictEqual(first, { title: 'Enter your NPI', hint: 'empty' });
});
