// Builds Framely's VST 3 host (native/vst-host) with Microsoft's C++ compiler: Windows only.
//
//   node scripts/bridge/vst-host.mjs --out <folder> [--test-effect]
//
// The VST 3 SDK (Steinberg, MIT) is not in this repository: its three parts are fetched from Steinberg's own
// repositories at the version pinned in bridge/tools.json and used only if they match their SHA-256. FRAMELY_VST3_SDK
// can name a folder that already has the three zips. --test-effect also builds the plugin the tests use
// (tests/native/test-effect), which is never packed.

import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const tools = JSON.parse(fs.readFileSync(path.join(root, 'bridge', 'tools.json'), 'utf8'));
const sha256 = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/** The SDK, laid out as its own includes expect: base/, pluginterfaces/ and public.sdk/ side by side. */
export async function vst3Sdk(work, log = console.log) {
  const sdk = path.join(work, 'vst3sdk');
  const stamp = path.join(sdk, 'version.txt');
  const { version, parts } = tools.vst3sdk;
  if (fs.existsSync(stamp) && fs.readFileSync(stamp, 'utf8') === version) return sdk;
  fs.rmSync(sdk, { recursive: true, force: true });
  fs.mkdirSync(sdk, { recursive: true });
  const given = (process.env.FRAMELY_VST3_SDK ?? '').trim();
  for (const part of parts) {
    const local = given ? path.join(given, part.file) : null;
    const zip = path.join(sdk, part.file);
    if (local && fs.existsSync(local)) fs.copyFileSync(local, zip);
    else {
      log(`downloading ${part.url}`);
      const response = await fetch(part.url, { redirect: 'follow', signal: AbortSignal.timeout(300_000) });
      if (!response.ok) throw new Error(`${part.url}: HTTP ${response.status}`);
      fs.writeFileSync(zip, Buffer.from(await response.arrayBuffer()));
    }
    const actual = sha256(zip);
    if (actual !== part.sha256) throw new Error(`${part.file}: SHA-256 ${actual} does not match the pinned ${part.sha256}; refusing to use it`);
    const into = path.join(sdk, 'unpacked');
    fs.mkdirSync(into, { recursive: true });
    const tar = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
    execFileSync(tar, ['-xf', zip, '-C', into]);
    fs.renameSync(path.join(into, part.folder), path.join(sdk, part.as));
    fs.rmSync(zip);
  }
  fs.writeFileSync(stamp, version);
  return sdk;
}

/** Where Visual Studio's compiler sets itself up for this processor. */
function compilerSetup(arch) {
  const vswhere = path.join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
  const component = arch === 'arm64' ? 'Microsoft.VisualStudio.Component.VC.Tools.ARM64' : 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64';
  const found = fs.existsSync(vswhere) ? execFileSync(vswhere, ['-latest', '-products', '*', '-requires', component, '-property', 'installationPath'], { encoding: 'utf8' }).trim() : '';
  const bat = path.join(found, 'VC', 'Auxiliary', 'Build', arch === 'arm64' ? 'vcvarsarm64.bat' : 'vcvars64.bat');
  if (!found || !fs.existsSync(bat)) throw new Error('The VST 3 host needs Visual Studio with C++ (its compiler was not found).');
  return bat;
}

const COMMON = ['base/source/baseiids.cpp', 'base/source/fbuffer.cpp', 'base/source/fdebug.cpp', 'base/source/fobject.cpp', 'base/source/fstreamer.cpp', 'base/source/fstring.cpp', 'base/source/updatehandler.cpp', 'base/thread/source/flock.cpp', 'pluginterfaces/base/conststringtable.cpp', 'pluginterfaces/base/coreiids.cpp', 'pluginterfaces/base/funknown.cpp', 'pluginterfaces/base/ustring.cpp', 'public.sdk/source/common/commoniids.cpp', 'public.sdk/source/common/memorystream.cpp', 'public.sdk/source/vst/vstinitiids.cpp'];
const HOST = ['public.sdk/source/common/commonstringconvert.cpp', 'public.sdk/source/common/threadchecker_win32.cpp', 'public.sdk/source/vst/hosting/connectionproxy.cpp', 'public.sdk/source/vst/hosting/hostclasses.cpp', 'public.sdk/source/vst/hosting/module.cpp', 'public.sdk/source/vst/hosting/module_win32.cpp', 'public.sdk/source/vst/hosting/parameterchanges.cpp', 'public.sdk/source/vst/hosting/pluginterfacesupport.cpp', 'public.sdk/source/vst/hosting/plugprovider.cpp', 'public.sdk/source/vst/hosting/processdata.cpp', 'public.sdk/source/vst/utility/stringconvert.cpp'];
const EFFECT = ['public.sdk/source/common/pluginview.cpp', 'public.sdk/source/main/dllmain.cpp', 'public.sdk/source/main/moduleinit.cpp', 'public.sdk/source/main/pluginfactory.cpp', 'public.sdk/source/vst/vstbus.cpp', 'public.sdk/source/vst/vstcomponentbase.cpp', 'public.sdk/source/vst/vstparameters.cpp', 'public.sdk/source/vst/vstsinglecomponenteffect.cpp'];

/** Compiles one program: everything through a response file, so nothing depends on how long a command line may be. */
// The host is a Windows program, not a console one: starting it never flashes a black window.
function compile({ sdk, work, name, sources, output, dll, setup, libraries }) {
  const objects = path.join(work, name);
  fs.rmSync(objects, { recursive: true, force: true });
  fs.mkdirSync(objects, { recursive: true });
  const response = path.join(objects, 'cl.rsp');
  // The C++ runtime is built in (/MT), so nothing else has to be on the computer.
  const flags = ['/nologo', '/std:c++17', '/utf-8', '/EHsc', '/O2', '/MT', '/MP4', '/W3', '/wd4996', '/guard:cf', '/DRELEASE=1', '/DNDEBUG=1', '/DUNICODE', '/D_UNICODE', '/DNOMINMAX', '/D_CRT_SECURE_NO_WARNINGS', `/I"${sdk}"`, `/Fo"${objects}\\\\"`, ...(dll ? ['/LD'] : [])];
  const link = ['/link', '/guard:cf', '/DYNAMICBASE', '/NXCOMPAT', `/OUT:"${output}"`, ...(dll ? [`/DEF:"${dll}"`, `/IMPLIB:"${path.join(objects, 'unused.lib')}"`] : ['/SUBSYSTEM:WINDOWS', '/ENTRY:wmainCRTStartup']), ...libraries];
  fs.writeFileSync(response, [...flags, ...sources.map((file) => `"${file}"`), link.join(' ')].join('\n'));
  const script = path.join(objects, 'build.cmd');
  fs.writeFileSync(script, `@echo off\r\ncall "${setup}" >nul\r\nif errorlevel 1 exit /b 1\r\ncl @"${response}"\r\n`);
  fs.mkdirSync(path.dirname(output), { recursive: true });
  const result = spawnSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/c', script], { cwd: objects, encoding: 'utf8', timeout: 600_000 });
  if (result.status !== 0) throw new Error(`${name} did not compile:\n${(result.stdout ?? '').slice(-6000)}${result.stderr ?? ''}`);
  return output;
}

export async function buildVstHost({ out, work, arch = process.arch, testEffect = false, log = console.log }) {
  if (process.platform !== 'win32') throw new Error('The VST 3 host is only built on Windows.');
  fs.mkdirSync(work, { recursive: true });
  const sdk = await vst3Sdk(work, log);
  const setup = compilerSetup(arch);
  const from = (files) => files.map((file) => path.join(sdk, ...file.split('/')));
  const host = compile({ sdk, work, name: 'framely-vst-host', setup, sources: [path.join(root, 'native', 'vst-host', 'main.cpp'), ...from(COMMON), ...from(HOST)], output: path.join(out, 'framely-vst-host.exe'), dll: null, libraries: ['user32.lib', 'gdi32.lib', 'ole32.lib', 'shell32.lib'] });
  let effect = null;
  if (testEffect) {
    const def = path.join(work, 'effect.def');
    fs.writeFileSync(def, 'LIBRARY\r\nEXPORTS\r\n  GetPluginFactory\r\n  InitDll\r\n  ExitDll\r\n');
    const inside = arch === 'arm64' ? 'arm64-win' : 'x86_64-win';
    effect = path.join(out, 'vst3', 'Framely Test.vst3');
    compile({ sdk, work, name: 'test-effect', setup, sources: [path.join(root, 'tests', 'native', 'test-effect', 'effect.cpp'), ...from(COMMON), ...from(EFFECT)], output: path.join(effect, 'Contents', inside, 'Framely Test.vst3'), dll: def, libraries: ['user32.lib', 'gdi32.lib', 'comctl32.lib', 'ole32.lib'] });
  }
  return { host, effect, licence: path.join(sdk, 'public.sdk', 'LICENSE.txt') };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const at = process.argv.indexOf('--out');
  const out = path.resolve(at > 0 ? process.argv[at + 1] : path.join(root, 'dist', 'bridge', 'vst-host'));
  const built = await buildVstHost({ out, work: path.join(root, 'dist', 'bridge', 'work', 'vst3'), testEffect: process.argv.includes('--test-effect') });
  console.log(built.host, built.effect ?? '');
}
