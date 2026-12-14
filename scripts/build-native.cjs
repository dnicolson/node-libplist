const { spawnSync } = require('node:child_process');
const { copyFileSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } = require('node:fs');
const { dirname, join, resolve } = require('node:path');

const root = resolve(__dirname, '..');
const nativeDir = join(root, 'dist', 'native');
const sources = join(nativeDir, 'source');
const addon = join(nativeDir, `${process.platform}-${process.arch}.node`);
const prepare = process.argv.includes('--prepare');
const nativeSources = ['addon-state.h', 'small-binary.c', 'streaming-xml.c', 'wrapped-base64.c'];

if (prepare) {
  const libplist = resolve(process.env.LIBPLIST_SOURCE || join(root, 'libplist'));
  mkdirSync(sources, { recursive: true });
  for (const file of nativeSources) copyFileSync(join(root, 'src', 'native', file), join(sources, file));
  for (const file of ['base64.c', 'base64.h']) copyFileSync(join(libplist, 'src', file), join(sources, file));
  for (const file of ['COPYING', 'COPYING.LESSER']) copyFileSync(join(libplist, file), join(sources, file));
}

function build() {
  const flags = {
    darwin: ['-bundle', '-undefined', 'dynamic_lookup'],
    linux: ['-shared', '-fPIC', '-ldl'],
  }[process.platform];
  if (!flags || !existsSync(join(sources, 'base64.c')) || Number(process.versions.napi) < 8) return;
  if (!prepare && existsSync(addon)) {
    try {
      require(addon);
      return;
    } catch (error) {
      if (error.code !== 'ERR_DLOPEN_FAILED') throw error;
    }
  }
  const include = [
    process.env.NODE_INCLUDE_DIR,
    resolve(dirname(process.execPath), '..', 'include', 'node'),
    '/usr/include/node',
    '/usr/local/include/node',
  ].find(path => path && existsSync(join(path, 'node_api.h')));
  if (!include) {
    console.warn('libplist: Node.js headers unavailable, using WebAssembly');
    return;
  }
  const temp = mkdtempSync(join(nativeDir, '.compile-'));
  const output = join(temp, 'plist.node');
  try {
    const compile = napi => spawnSync(process.env.CC || 'cc', [
      '-O3', '-Wall', '-Wextra', `-DNAPI_VERSION=${napi}`, `-I${include}`, `-I${sources}`,
      ...['streaming-xml.c', 'small-binary.c', 'wrapped-base64.c', 'base64.c'].map(file => join(sources, file)),
      ...flags, '-o', output,
    ], { encoding: 'utf8' });
    const napi = Number(process.versions.napi) >= 10 ? 10 : 8;
    let result = compile(napi);
    if (result.status !== 0 && !result.error && napi === 10) result = compile(8);
    if (result.status === 0) {
      renameSync(output, addon);
    } else {
      console.warn('libplist: native addon build unavailable, using WebAssembly');
      if (prepare) console.warn(result.stderr || result.error?.message);
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

build();
