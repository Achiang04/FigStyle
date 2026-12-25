const esbuild = require('esbuild');
const fs = require('fs');
const path = require('path');

const isWatch = process.argv.includes('--watch');

const distDir = path.resolve(__dirname, 'dist');
if (!fs.existsSync(distDir)) {
  fs.mkdirSync(distDir, { recursive: true });
}

function copyUI() {
  const uiSrc = path.resolve(__dirname, 'src/ui.html');
  const uiDist = path.resolve(__dirname, 'dist/ui.html');
  if (fs.existsSync(uiSrc)) {
    const plan = fs.readFileSync(path.resolve(__dirname, 'src/plan.js'), 'utf8');
    const html = fs.readFileSync(uiSrc, 'utf8').replace('/*__PLAN__*/', () => plan);
    fs.writeFileSync(uiDist, html);
    console.log('[build] Built dist/ui.html');
  }
}

async function run() {
  copyUI();

  const ctx = await esbuild.context({
    entryPoints: ['src/code.ts'],
    bundle: true,
    outfile: 'dist/code.js',
    target: 'es2020',
    platform: 'browser',
    minify: !isWatch,
    sourcemap: isWatch ? 'inline' : false,
    logLevel: 'info'
  });

  if (isWatch) {
    console.log('[build] Watching for changes...');
    for (const file of ['src/ui.html', 'src/plan.js']) {
      fs.watch(path.resolve(__dirname, file), copyUI);
    }
    await ctx.watch();
  } else {
    await ctx.rebuild();
    await ctx.dispose();
    console.log('[build] Build completed successfully.');
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
