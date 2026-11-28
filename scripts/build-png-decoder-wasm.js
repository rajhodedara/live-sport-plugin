// scripts/build-png-decoder-wasm.js
// Reproducibly compiles freestanding libdeflate + PNG unfilterer + Adler-32
// into cloudflare-worker/png-unfilter.wasm with Clang -O3 -msimd128.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_LIBDEFLATE = path.resolve(ROOT, '../nuvio-re-lab/.toolchains/libdeflate-1.26');
const DEFAULT_WASI_SDK = path.resolve(ROOT, '../nuvio-re-lab/.toolchains/wasi-sdk-34.0-x86_64-linux');

function toWslPath(winPath) {
  const normalized = path.resolve(winPath).replace(/\\/g, '/');
  const match = normalized.match(/^([A-Za-z]):\/(.*)$/);
  if (!match) return normalized;
  return `/mnt/${match[1].toLowerCase()}/${match[2]}`;
}

function build() {
  const libdeflateDir = process.env.LIBDEFLATE_DIR || DEFAULT_LIBDEFLATE;
  const wasiSdkDir = process.env.WASI_SDK_DIR || DEFAULT_WASI_SDK;
  const outWasm = path.join(ROOT, 'cloudflare-worker', 'png-unfilter.wasm');
  const bridgeC = path.join(ROOT, 'scripts', 'wasm', 'png_decoder_bridge.c');

  if (!fs.existsSync(libdeflateDir)) {
    throw new Error(`libdeflate source directory not found: ${libdeflateDir}`);
  }
  if (!fs.existsSync(wasiSdkDir)) {
    throw new Error(`wasi-sdk directory not found: ${wasiSdkDir}`);
  }

  const isWin = process.platform === 'win32';
  const p = isWin ? toWslPath : (x) => path.resolve(x);

  const clangBin = `${p(wasiSdkDir)}/bin/clang`;
  const sysroot = `${p(wasiSdkDir)}/share/wasi-sysroot`;
  const libdef = p(libdeflateDir);

  const args = [
    '--target=wasm32-unknown-unknown',
    `--sysroot=${sysroot}`,
    '-nostdlib',
    '-O3',
    '-msimd128',
    '-mbulk-memory',
    '-DFREESTANDING',
    '-fno-exceptions',
    `-I${libdef}`,
    `-I${libdef}/lib`,
    '-Wl,--no-entry',
    '-Wl,--export-dynamic',
    '-Wl,-z,stack-size=65536',
    '-Wl,--initial-memory=196608',
    '-Wl,--max-memory=134217728',
    '-Wl,--strip-all',
    p(bridgeC),
    `${libdef}/lib/deflate_decompress.c`,
    `${libdef}/lib/zlib_decompress.c`,
    `${libdef}/lib/adler32.c`,
    `${libdef}/lib/utils.c`,
    '-o',
    p(outWasm)
  ];

  console.log('[build-png-decoder-wasm] Compiling freestanding SIMD Wasm module...');
  if (isWin) {
    execFileSync('wsl', ['-d', 'Ubuntu', '--', clangBin, ...args], { stdio: 'inherit' });
  } else {
    execFileSync(clangBin, args, { stdio: 'inherit' });
  }

  const bytes = fs.readFileSync(outWasm);
  const mod = new WebAssembly.Module(bytes);
  const imports = WebAssembly.Module.imports(mod);
  const exports = WebAssembly.Module.exports(mod).map((e) => `${e.name}:${e.kind}`);

  console.log(`[build-png-decoder-wasm] Output: ${outWasm}`);
  console.log(`[build-png-decoder-wasm] Binary size: ${bytes.length} bytes (${(bytes.length / 1024).toFixed(2)} KiB)`);
  console.log(`[build-png-decoder-wasm] Imports (${imports.length}): ${JSON.stringify(imports)}`);
  console.log(`[build-png-decoder-wasm] Exports (${exports.length}): ${exports.join(', ')}`);

  if (imports.length > 0) {
    throw new Error(`Expected 0 imports for freestanding Wasm module, got ${imports.length}`);
  }
}

if (require.main === module) {
  build();
}

module.exports = { build };
