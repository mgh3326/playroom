// Writes a folder shaped like a Unity web build: a loader, and brotli packed
// framework, data and wasm, all reached by relative paths.
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { brotliCompressSync } from 'node:zlib';

// (module (func (export "answer") (result i32) i32.const 42))
export const WASM = Buffer.from(
  '0061736d010000000105016000017f03020100070a0106616e7377657200000a06010400412a0b',
  'hex',
);
export const DATA = Buffer.from('unity-like data\n'.repeat(4096));
const FRAMEWORK = 'window.unityFramework = { name: "framework" };\n';

const LOADER = `window.createUnityInstance = async function (status) {
  await new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'Build/demo.framework.js.br';
    script.onload = resolve;
    script.onerror = () => reject(new Error('framework did not load'));
    document.body.appendChild(script);
  });
  const data = await fetch('Build/demo.data.br').then((response) => response.arrayBuffer());
  const wasm = await WebAssembly.instantiateStreaming(fetch('Build/demo.wasm.br'));
  status.textContent =
    'loaded ' + window.unityFramework.name + ' data=' + data.byteLength + ' wasm=' + wasm.instance.exports.answer();
};
`;

const INDEX = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<title>unity-like build</title>
<link rel="shortcut icon" href="TemplateData/favicon.ico">
<body>
<p id="status">loading</p>
<script src="Build/demo.loader.js"></script>
<script>
  createUnityInstance(document.getElementById('status')).catch((error) => console.error(error.message));
</script>
`;

export async function writeUnityLikeBuild(dir) {
  await mkdir(join(dir, 'Build'), { recursive: true });
  await mkdir(join(dir, 'TemplateData'), { recursive: true });
  await writeFile(join(dir, 'index.html'), INDEX);
  await writeFile(join(dir, 'TemplateData/favicon.ico'), Buffer.from([0, 0, 1, 0, 0, 0]));
  await writeFile(join(dir, 'Build/demo.loader.js'), LOADER);
  await writeFile(join(dir, 'Build/demo.framework.js.br'), brotliCompressSync(FRAMEWORK));
  await writeFile(join(dir, 'Build/demo.data.br'), brotliCompressSync(DATA));
  await writeFile(join(dir, 'Build/demo.wasm.br'), brotliCompressSync(WASM));
}
