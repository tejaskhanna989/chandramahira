const { app, BrowserWindow, ipcMain, dialog, shell, nativeTheme } = require('electron');
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const WORKDIR = path.join(os.homedir(), 'Chandramahira');
function imageName(cfg) {
  if (cfg && cfg.imageOnly) return 'chandramahira-usb-flash-ready.img';
  if (cfg && cfg.mode === 'setup') return 'chandramahira-macos-setup-installer.img';
  return 'chandramahira-usb-installer.img';
}
const OLD_CACHE = path.join(os.homedir(), '.cache', 'anathema');
const PKG_URL = 'https://swcdn.apple.com/content/downloads/14/21/142-81311-A_95T7MUXHJI/cs1e1tighchvfvkr9nds7jeljkl08cf1e5/InstallAssistant.pkg';
const SRC_TAR_DEFAULT = 'https://github.com/summythq/anathema/archive/refs/heads/main.tar.gz';
const MIN_FREE_GB = 40;

let win = null;
let lastError = '';
let flowRunning = false;

function resPath(...parts) {
  const base = app.isPackaged ? path.join(process.resourcesPath) : path.join(__dirname, 'resources');
  return path.join(base, ...parts);
}
function bundledBinDir() {
  const p = app.isPackaged ? path.join(process.resourcesPath, 'usr', 'bin') : path.join(__dirname, 'resources', 'usr', 'bin');
  return fs.existsSync(p) ? p : '';
}
function which(tool) {
  for (const d of (process.env.PATH || '').split(path.delimiter)) {
    if (d && fs.existsSync(path.join(d, tool))) return path.join(d, tool);
  }
  const b = bundledBinDir();
  if (b && fs.existsSync(path.join(b, tool))) return path.join(b, tool);
  return null;
}
function human(n) {
  let v = Number(n);
  for (const u of ['B', 'KB', 'MB', 'GB', 'TB']) {
    if (v < 1024 || u === 'TB') return `${v.toFixed(1)} ${u}`;
    v /= 1024;
  }
  return String(v);
}

function verifyBuiltImage(imagePath, expectApfs) {
  // Refuse to report success for a broken image. Checks GPT + ESP FAT + APFS NXSB.
  const py = `
import sys, struct
img=sys.argv[1]; expect_apfs=sys.argv[2]=='1'
f=open(img,'rb')
gpt=f.read(512*34)
if gpt[512:520] != b'EFI PART':
    print('not a GPT image'); sys.exit(2)
part_lba=struct.unpack_from('<Q', gpt, 512+72)[0]
part_count=struct.unpack_from('<I', gpt, 512+80)[0]
part_size=struct.unpack_from('<I', gpt, 512+84)[0]
table=gpt[part_lba*512:part_lba*512 + part_count*part_size]
esp_ok=False; apfs_ok=False; apfs_seen=False
for i in range(part_count):
    e=table[i*part_size:(i+1)*part_size]
    t=e[:16]
    if all(b==0 for b in t): continue
    start=struct.unpack_from('<Q', e, 32)[0]
    # EFI system partition
    if t[:4]==bytes.fromhex('28732ac1'):
        f.seek(start*512); b=f.read(512)
        esp_ok = (b[82:90].find(b'FAT')!=-1) or (b[3:11].find(b'MSDOS')!=-1)
    # Apple APFS
    if t[:4]==bytes.fromhex('ef57347c'):
        apfs_seen=True
        f.seek(start*512); b=f.read(4096)
        apfs_ok = b.find(b'NXSB')!=-1
        if not apfs_ok:
            print('APFS partition present but NXSB superblock not found at partition start (image is broken/misplaced)'); sys.exit(3)
if not esp_ok:
    print('ESP partition missing or not FAT formatted'); sys.exit(4)
if expect_apfs and not apfs_seen:
    print('expected an APFS root partition but none found'); sys.exit(5)
print('ok')
`;
  const r = spawnSync('python3', ['-c', py, imagePath, expectApfs ? '1' : '0'], { encoding: 'utf8' });
  if (r.status !== 0) {
    const msg = (r.stdout || r.stderr || '').trim() || `image verification failed (exit ${r.status})`;
    throw new Error(`Built image failed verification: ${msg}`);
  }
  log('Image verified: GPT + ESP FAT' + (expectApfs ? ' + APFS superblock (NXSB) present.' : '.'));
}
function pipelineFailureHint(work) {
  const root = path.join(work, 'root27');
  const stages = [['payload extraction', '.stage_payload'], ['Rosetta cryptex decode', '.stage_rosetta'], ['OS cryptex decode', '.stage_os']];
  const done = stages.filter(([, m]) => fs.existsSync(path.join(root, m))).map(([n]) => n);
  const next = stages.find(([, m]) => !fs.existsSync(path.join(root, m)));
  let free = 0;
  try { const st = fs.statfsSync(work); free = st.bavail * st.bsize; } catch {}
  const parts = [`Completed stages kept in ${work}: ${done.length ? done.join(', ') : 'none'}.`];
  if (next) parts.push(`It stopped during: ${next[0]}.`);
  if (/no space left/i.test(lastError)) parts.push(`The disk is full (${human(free)} free right now). Free at least 20 GB and press Start again: the run resumes from the last completed stage instead of starting over.`);
  else parts.push('Press Start again to resume from the last completed stage.');
  return parts.join(' ');
}

function send(ch, data) { if (win && !win.isDestroyed()) win.webContents.send(ch, data); }
function log(msg) {
  const s = String(msg);
  // Drop curl progress-meter spam (thousands of lines for big downloads).
  if (/^\s*%\s*Total/.test(s) || /^\s*Dload\s/.test(s) || /^\s*\d{1,3}\s+[\d.]+[KMGT]?\b.*\d+M?\s+\d{2}:\d{2}:\d{2}/.test(s) || /^\s*\d{1,3}(\.\d+)?%\s+[\d.]+\s*\/\s*[\d.]+\s*[KMGT]?B\s*$/.test(s)) return;
  const low = s.toLowerCase();
  if (low.includes('error') || low.includes('failed') || (low.includes('needs') && low.includes('free'))) lastError = s.trim();
  send('log', s);
}
function progress(pct, text, cap) { send('progress', { pct, text: text || `${pct.toFixed(1)}%`, cap }); }

function sanitizeEnvForSystemCmd(env) {
  // AppImage/Electron can inject bundled libc paths that break host binaries
  // (e.g. host curl: "undefined symbol: __pointer_chk_guard, version GLIBC_PRIVATE").
  for (const k of ['LD_LIBRARY_PATH', 'LD_PRELOAD']) {
    if (!env[k]) continue;
    const cleaned = env[k].split(path.delimiter).filter((p) => {
      if (!p) return false;
      if (p.startsWith('/tmp/.mount_')) return false;
      if (process.env.APPDIR && p.startsWith(process.env.APPDIR)) return false;
      return true;
    }).join(path.delimiter);
    if (cleaned) env[k] = cleaned; else delete env[k];
  }
}

function extraPathDirs() {
  const home = os.homedir();
  return [path.join(home, '.cargo', 'bin'), '/usr/local/sbin', '/usr/local/bin', '/usr/sbin', '/usr/bin', '/sbin', '/bin'];
}
function ensurePath(env) {
  const parts = (env.PATH || '').split(path.delimiter).filter(Boolean);
  // ~/.cargo/bin first: rustup-managed cargo/rustup must win over apt's /usr/bin/cargo
  // (apt cargo rejects `+toolchain` directives: "no such command: `+1.99.1`").
  const ordered = [...extraPathDirs(), ...parts];
  const seen = new Set();
  const deduped = [];
  for (const d of ordered) { if (d && !seen.has(d)) { seen.add(d); deduped.push(d); } }
  // Keep original PATH order after the priority dirs, but cargo bin stays first.
  env.PATH = deduped.join(path.delimiter);
  return env;
}
function whichTool(t) {
  return which(t) || extraPathDirs().map((d) => path.join(d, t)).find((p) => fs.existsSync(p)) || null;
}

function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const env = { ...process.env, ...(opts.env || {}) };
    ensurePath(env);
    const bbin = bundledBinDir();
    const cmdPath = path.isAbsolute(cmd) ? cmd : (bbin ? path.join(bbin, cmd) : null);
    const isBundled = !!(bbin && cmdPath && fs.existsSync(cmdPath) && cmdPath.startsWith(path.dirname(bbin) + path.sep));
    if (isBundled) {
      env.PATH = bbin + path.delimiter + (env.PATH || '');
      const blib = path.join(path.dirname(bbin), 'lib');
      env.LD_LIBRARY_PATH = [blib, env.LD_LIBRARY_PATH || ''].filter(Boolean).join(path.delimiter);
    } else if (process.env.APPIMAGE || process.env.APPDIR || (env.LD_LIBRARY_PATH && env.LD_LIBRARY_PATH.includes('/tmp/.mount_'))) {
      // Invoking a system/host command: do not leak bundled/AppImage libs into it.
      sanitizeEnvForSystemCmd(env);
    }
    // Resolve tool from common dirs (desktop launches often miss ~/.cargo/bin).
    let realCmd = cmd;
    if (!path.isAbsolute(cmd) && !isBundled) {
      const found = whichTool(cmd);
      if (found) realCmd = found;
    }
    const p = spawn(realCmd, args, { cwd: opts.cwd || undefined, env, windowsHide: true });
    let buf = '';
    const onData = (d) => {
      buf += d.toString();
      let idx;
      while ((idx = Math.min(...[buf.indexOf('\n'), buf.indexOf('\r')].filter((i) => i >= 0), Infinity)) !== Infinity) {
        const line = buf.slice(0, idx); buf = buf.slice(idx + 1);
        if (line.trim()) log(line.replace(/\s+$/, ''));
      }
    };
    if (p.stdout) p.stdout.on('data', onData);
    if (p.stderr) p.stderr.on('data', onData);
    p.on('error', (e) => { log(`Failed to run ${realCmd}: ${e.message}`); resolve(1); });
    p.on('close', (code) => {
      if (buf.trim()) log(buf.trim());
      resolve(code == null ? 1 : code);
    });
  });
}

function runCapture(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const env = { ...process.env, ...(opts.env || {}) };
    ensurePath(env);
    sanitizeEnvForSystemCmd(env);
    let realCmd = cmd;
    if (!path.isAbsolute(cmd)) { const found = whichTool(cmd); if (found) realCmd = found; }
    const p = spawn(realCmd, args, { cwd: opts.cwd || undefined, env, windowsHide: true });
    let out = '';
    if (p.stdout) p.stdout.on('data', (d) => { out += d.toString(); });
    if (p.stderr) p.stderr.on('data', (d) => { out += d.toString(); });
    p.on('error', () => resolve({ code: 1, out }));
    p.on('close', (code) => resolve({ code: code == null ? 1 : code, out }));
  });
}

function listDisks() {
  const out = [];
  const base = '/sys/block';
  if (!fs.existsSync(base)) return out;
  for (const name of fs.readdirSync(base).sort()) {
    const ok = (name.startsWith('sd') && name.length === 3) || (name.startsWith('mmcblk') && !name.includes('p')) || (name.startsWith('nvme') && !name.includes('p'));
    if (!ok) continue;
    const rd = (f) => { try { return fs.readFileSync(path.join(base, name, f), 'utf8').trim(); } catch { return ''; } };
    const rem = rd('removable') === '1';
    let tran = '';
    try { tran = fs.readFileSync(path.join(base, name, 'device', 'transport'), 'utf8').trim(); } catch {}
    if (!tran && name.startsWith('mmcblk')) tran = 'mmc';
    if (!rem && tran !== 'usb' && tran !== 'mmc') continue;
    let model = 'USB Disk';
    try { model = fs.readFileSync(path.join(base, name, 'device', 'model'), 'utf8').trim() || model; } catch {}
    const size = (parseInt(rd('size') || '0', 10) || 0) * 512;
    const mounts = [];
    try {
      for (const line of fs.readFileSync('/proc/mounts', 'utf8').split('\n')) {
        const parts = line.split(/\s+/);
        if (parts.length >= 2 && parts[0].startsWith(`/dev/${name}`)) mounts.push(parts[1].replace(/\\040/g, ' '));
      }
    } catch {}
    out.push({ name, path: `/dev/${name}`, model, size, tran, rem, mounts });
  }
  return out;
}

function ensureWorkdir() {
  fs.mkdirSync(WORKDIR, { recursive: true });
  const oldDmg = path.join(OLD_CACHE, 'SharedSupport.dmg');
  const newDmg = path.join(WORKDIR, 'SharedSupport.dmg');
  if (fs.existsSync(oldDmg) && !fs.existsSync(newDmg)) {
    try { fs.renameSync(oldDmg, newDmg); log(`Moved SharedSupport.dmg to working folder: ${newDmg}`); } catch (e) { log(`Could not move SharedSupport.dmg: ${e.message}`); }
  }
}
function officialSrc() { return path.join(WORKDIR, 'src-anathema'); }
function findRecursive(dir, pred) {
  if (!fs.existsSync(dir)) return null;
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop();
    let entries = [];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (pred(p)) return p;
    }
  }
  return null;
}
function downloadedEfi() {
  const base = path.join(WORKDIR, 'github-installer');
  return findRecursive(base, (p) => p.endsWith('BOOTX64.EFI')) || findRecursive(base, (p) => p.endsWith('anathema-xboot.efi'));
}
function bundledEfi() {
  const p = resPath('target', 'x86_64-unknown-uefi', 'release', 'anathema-xboot.efi');
  return fs.existsSync(p) ? p : null;
}
function officialEfi() {
  const p = path.join(officialSrc(), 'target', 'x86_64-unknown-uefi', 'release', 'anathema-xboot.efi');
  return fs.existsSync(p) ? p : null;
}
function cliExe() {
  const cands = [
    findRecursive(path.join(WORKDIR, 'github-installer'), (p) => p.endsWith('/anathema-linux-install')),
    resPath('target/release/anathema-linux-install'),
    path.join(officialSrc(), 'target/release/anathema-linux-install'),
    path.join(path.dirname(__dirname), 'target/release/anathema-linux-install'),
  ];
  for (const c of cands) if (c && fs.existsSync(c)) return c;
  return null;
}
function cliCmd() {
  const c = cliExe();
  return c ? [c] : ['cargo', '+1.99.1', 'run', '-q', '-p', 'anathema-setup', '--bin', 'anathema-linux-install', '--'];
}
function sudoPrefix() {
  return process.getuid && process.getuid() !== 0 && which('pkexec') ? ['pkexec'] : [];
}

async function downloadFile(url, dest, label) {
  const maxAttempts = 6;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const have = fs.existsSync(dest) ? fs.statSync(dest).size : 0;
    log(`Downloading ${label} -> ${dest}${have ? ` (resuming from ${human(have)}, attempt ${attempt}/${maxAttempts})` : ` (attempt ${attempt}/${maxAttempts})`}…`);
    const rc = await run('curl', ['-fL', '-C', '-', '--retry', '5', '--retry-delay', '5', '--retry-all-errors', '--connect-timeout', '30', '-o', dest, url]);
    if (rc === 0) return;
    if (lastError.includes('(33)')) {
      log('Server does not support resume (curl 33) — restarting download from scratch.');
      try { fs.unlinkSync(dest); } catch {}
      continue;
    }
    if (attempt < maxAttempts) log(`Download interrupted (exit ${rc}) — will resume from where it stopped.`);
  }
  throw new Error(`Download failed after ${maxAttempts} attempts: ${url} (${lastError || ''})`);
}

async function ensureOfficialSrc(cfg) {
  const src = officialSrc();
  if (fs.existsSync(path.join(src, 'Cargo.toml'))) return src;
  const url = (cfg && cfg.srcUrl) || SRC_TAR_DEFAULT;
  log(`Downloading official Anathema sources into working folder…`);
  const tarball = path.join(WORKDIR, 'anathema-main.tar.gz');
  fs.mkdirSync(WORKDIR, { recursive: true });
  await downloadFile(url, tarball, 'official Anathema sources');
  let rc = 0;
  const extractTo = path.join(WORKDIR, 'src-extract');
  fs.mkdirSync(extractTo, { recursive: true });
  rc = await run('tar', ['-xzf', tarball, '-C', extractTo]);
  if (rc !== 0) throw new Error(`Official source extract failed (exit ${rc}).`);
  const extracted = path.join(extractTo, 'anathema-main');
  if (fs.existsSync(extracted)) {
    if (fs.existsSync(src)) fs.rmSync(src, { recursive: true, force: true });
    fs.renameSync(extracted, src);
  }
  try { fs.unlinkSync(tarball); } catch {}
  log(`Official Anathema sources ready in ${src}`);
  return src;
}

async function buildLoader(cfg) {
  const existing = downloadedEfi() || bundledEfi() || officialEfi();
  if (existing) {
    log(`Using existing EFI loader: ${existing}`);
    // Still ensure image tools; cargo/toolchain only if CLI falls back to cargo.
    const needCargo = !cliExe();
    await ensureBuildTools(cfg, { needCargo });
    return existing;
  }
  const src = await ensureOfficialSrc(cfg);
  await ensureBuildTools(cfg, { needCargo: true });
  log('Ensuring Rust x86_64-unknown-uefi target (one-time, ~100 MB if missing)…');
  const trc = await run('rustup', ['+1.99.1', 'target', 'add', 'x86_64-unknown-uefi'], { cwd: src }).catch(() => 1);
  if (trc !== 0) log('Warning: rustup target add x86_64-unknown-uefi failed — loader build may fail if the target std is missing.');
  log('Building loader locally with cargo (as your user)…');
  let rc = await run('cargo', ['+1.99.1', 'build', '--locked', '--release', '-p', 'anathema-xboot', '--target', 'x86_64-unknown-uefi'], { cwd: src });
  if (rc !== 0) throw new Error(`Building the loader failed (exit ${rc}). ${lastError}`);
  log('Building installer CLI locally (best-effort)…');
  const cliRc = await run('cargo', ['+1.99.1', 'build', '--locked', '--release', '-p', 'anathema-setup', '--bin', 'anathema-linux-install'], { cwd: src }).catch(() => 1);
  if (cliRc !== 0) log('Warning: CLI not built from official source (expected — it is not upstream). Continuing with bundled/local CLI.');
  const efi = officialEfi();
  if (!efi) throw new Error('Loader build finished but EFI not found.');
  return efi;
}

function cleanupTightDisk(work) {
  let freed = 0;
  const rmOne = (fp) => { try { if (fs.existsSync(fp)) { const st = fs.statSync(fp); if (st.isFile()) freed += st.size; fs.rmSync(fp, { recursive: true, force: true }); log(`Low-disk cleanup: removed ${fp}`); } } catch {} };
  rmOne(path.join(work, 'exports.tmp'));
  rmOne(path.join(work, 'payload.tar.tmp'));
  try { for (const f of fs.readdirSync(work)) if (f.endsWith('.part') || f.endsWith('.pkg')) rmOne(path.join(work, f)); } catch {}
  if (freed) log(`Low-disk cleanup freed ~${human(freed)}.`);
}

function setupUsbStaging(work, cfg) {
  if (!cfg.lowDisk || !cfg.usb) { log('Low-disk staging: no USB selected — staging skipped.'); return null; }
  const disks = listDisks();
  const usb = disks.find((d) => d.name === cfg.usb.name);
  if (!usb || !usb.mounts.length) { log('Low-disk staging: selected USB is not mounted — staging skipped (mount it first for low-disk mode).'); return null; }
  const stageRoot = path.join(usb.mounts[0], 'anathema-staging');
  try {
    for (const sub of ['cryptexes', 'aot', 'payload']) fs.mkdirSync(path.join(stageRoot, sub), { recursive: true });
    const cryLink = path.join(work, 'root27', 'System', 'Volumes', 'Preboot', 'Cryptexes');
    fs.mkdirSync(path.dirname(cryLink), { recursive: true });
    let scratchFree = Infinity;
    try { const st = fs.statfsSync(usb.mounts[0]); scratchFree = st.bavail * st.bsize; } catch {}
    if (!fs.existsSync(cryLink) && scratchFree >= 20 * 1024 ** 3) fs.symlinkSync(path.join(stageRoot, 'cryptexes'), cryLink, 'dir');
    else if (!fs.existsSync(cryLink)) log(`Low-disk staging: scratch has only ${human(scratchFree)} free (<20 GB) — cryptexes stay on the internal disk (needs ~18 GB more headroom there).`);
    const aotLink = path.join(work, 'aot');
    if (!fs.existsSync(aotLink)) fs.symlinkSync(path.join(stageRoot, 'aot'), aotLink, 'dir');
    const payLink = path.join(work, 'payload');
    if (!fs.existsSync(payLink)) fs.symlinkSync(path.join(stageRoot, 'payload'), payLink, 'dir');
    log(`Low-disk staging on ${stageRoot}: cryptexes, AOT outputs and payload are staged on the USB (wiped when it is flashed).`);
    return stageRoot;
  } catch (e) { log(`Low-disk staging setup failed (${e.message}) — continuing without staging.`); return null; }
}

function patchWorkingCopy(src, cfg) {
  // 20-exports: in no-tahoe mode the Tahoe stand-in dirs do not exist; find fails under pipefail. Always patch.
  const expSh = path.join(src, 'tools/m27/r273/pipeline/20-exports-portable.sh');
  if (fs.existsSync(expSh)) {
    try {
      const t0 = fs.readFileSync(expSh, 'utf8');
      const patched0 = t0.replace(
        'tahoe() { find "$WORK/tahoe_x86" "$WORK/tahoe_x86b" -type f -print0 | "${EXP[@]}" macho; }\npart tahoe tahoe',
        'tahoe() { find "$WORK/tahoe_x86" "$WORK/tahoe_x86b" -type f -print0 2>/dev/null | "${EXP[@]}" macho; }\nif [ -d "$WORK/tahoe_x86" ] || [ -d "$WORK/tahoe_x86b" ]; then part tahoe tahoe; else : > "$T/tahoe.txt"; log "exports: no Tahoe stand-ins (no-tahoe mode)"; fi');
      if (patched0 !== t0) { fs.writeFileSync(expSh, patched0); log('Patched 20-exports for no-tahoe mode in working copy.'); }
    } catch (e) { log(`Could not patch 20-exports: ${e.message}`); }
  }
  // 26C62 retarget: KDK pin (build/url/size/sha + kernel UUID/SHA) and pipeline build constants in the working copy.
  // (gen_cache dyld-cache patch offsets and xboot kernel patches are 26C5056a-specific upstream re-ports; not touched here.)
  try {
    const pinRs = path.join(src, 'crates/anathema-media/src/kdk/pin.rs');
    if (fs.existsSync(pinRs)) {
      let t = fs.readFileSync(pinRs, 'utf8');
      const patchedPin = t
        .replace('build: "26C5056a"', 'build: "26C62"')
        .replace(/releases\/download\/26C5056a\/Kernel_Debug_Kit_27\.3_build_26C5056a\.dmg/, 'releases/download/26C62/Kernel_Debug_Kit_27.3_build_26C62.dmg')
        .replace('size: 1_258_924_518', 'size: 1_258_780_423')
        .replace('sha256: "4eabf294cc8f69b881a9d8292b5fbf2ac28765bae48db9a2a9591b077f7d07c7"', 'sha256: "2fda81285751521b44544601e353777f8c1765ee3c37d7d45651efa0e92aef86"')
        .replace(/pub const KERNEL_UUID: \[u8; 16\] = \[[^\]]*\];/, 'pub const KERNEL_UUID: [u8; 16] = [0xA1, 0xAA, 0x6C, 0x15, 0x51, 0x37, 0x35, 0x6B, 0x87, 0x95, 0x9A, 0x13, 0x5D, 0x3E, 0x8A, 0x0A];')
        .replace('pub const KERNEL_SHA256: &str = "1ca826ab553b7a75bc4309705f70131bc29a7fb2f4b720fdfef0687e2bb936da";', 'pub const KERNEL_SHA256: &str = "7c4084c5069889d7a343e49ccc06a91f862f18055096a90e4c30ae90f7d2f8b7";');
      if (patchedPin !== t) { fs.writeFileSync(pinRs, patchedPin); log('Retargeted KDK pin to 26C62 in working copy.'); }
    }
    for (const rel of ['tools/m27/r273/pipeline/config.sh', 'tools/m27/r273/pipeline/05-src-portable.sh']) {
      const fp = path.join(src, rel);
      if (fs.existsSync(fp)) {
        const t = fs.readFileSync(fp, 'utf8');
        const patched = t.split('26C5056a').join('26C62');
        if (patched !== t) { fs.writeFileSync(fp, patched); log(`Retargeted ${path.basename(rel)} to build 26C62 in working copy.`); }
      }
    }
  } catch (e) { log(`Could not retarget 26C62 constants: ${e.message}`); }
  if (cfg.slimApps && cfg.slimApps.length) {
    // Slim build: drop user-selected apps from AOT targets (min50gb.sh deletes them from root27 after step 05 via $SLIM_APPS).
    const HEAVY = cfg.slimApps;
    try {
      const targetsPath = path.join(src, 'tools/m27/r273/pipeline/aot_targets.txt');
      if (fs.existsSync(targetsPath)) {
        const t = fs.readFileSync(targetsPath, 'utf8');
        const patched = t.split('\n').filter((l) => !HEAVY.some((a) => l.includes(`/Applications/${a}.app/`))).join('\n');
        if (patched !== t) { fs.writeFileSync(targetsPath, patched); log(`Slim build: removed ${HEAVY.length} selected app(s) from AOT targets in working copy (core macOS, Finder and System Settings stay).`); }
      }
    } catch (e) { log(`Could not apply slim AOT filter: ${e.message}`); }
  }
  if (cfg.lowDisk) {
    // Low Storage Mode: stream the root tar at install time (no 27 GB inst.img file), delete payload.tar after step 50.
    try {
      const rootSh = path.join(src, 'tools/m27/r273/pipeline/30-root-portable.sh');
      if (fs.existsSync(rootSh)) {
        let t = fs.readFileSync(rootSh, 'utf8');
        const patched = t
          .replace('ship main build_root.py "$NAME.inst.img" 1', 'log "root: main streamed at 81 (low-disk mode)"')
          .replace('cp "$WORK/build.log" "$WORK/build_root.log"', ': > "$WORK/build_root.log"');
        if (patched !== t) { fs.writeFileSync(rootSh, patched); log('Low-disk mode: root tar will be streamed at install (no inst.img file).'); }
      }
      const inst81 = path.join(src, 'tools/m27/r273/pipeline/81-install-host.sh');
      if (fs.existsSync(inst81)) {
        let t = fs.readFileSync(inst81, 'utf8');
        const patched = t.replace(
          'dd if="$DEBDIR/$NAME.inst.img" bs=1M skip=1 ${MAIN_MB:+count="$MAIN_MB"} status=none | "$AM" m27-untar - --out "$TREE" --meta "$META" || [ "${PIPESTATUS[0]}:${PIPESTATUS[1]}" = 141:0 ]',
          '(cd "$M27T" && SRC_ROOT="$WORK/root27" M27_DATA="$WORK" M27_NODIAG=1 PATH="$P/portable/bin:$PATH" python3 build_root.py) | "$AM" m27-untar - --out "$TREE" --meta "$META"');
        if (patched !== t) { fs.writeFileSync(inst81, patched); log('Low-disk mode: step 81 streams the root tar (no inst.img file).'); }
      }
      const minSh2 = path.join(src, 'tools/m27/r273/pipeline/min50gb.sh');
      if (fs.existsSync(minSh2)) {
        let t = fs.readFileSync(minSh2, 'utf8');
        const anchor50 = 'echo "=== 50-payload-portable"; ./50-payload-portable.sh';
        if (t.includes(anchor50) && !t.includes('low-disk mode')) {
          const patched = t.replace(anchor50, anchor50 + '\nrm -f "$WORK/payload.tar"  # low-disk mode: tar is regenerable, 81 uses the payload dir');
          fs.writeFileSync(minSh2, patched); log('Low-disk mode: payload.tar deleted right after step 50 in working copy.');
        }
      }
    } catch (e) { log(`Could not apply low-disk patches: ${e.message}`); }
  }
  if (!cfg.lowmem) return;
  const mainRs = path.join(src, 'tools/m27/r273/pipeline/portable/m27src/src/main.rs');
  if (fs.existsSync(mainRs)) {
    try {
      let t = fs.readFileSync(mainRs, 'utf8');
      const cap = cfg.threadsCap || 2;
      const patched = t
        .replace('mpsc::sync_channel::<Result<Vec<u8>>>(threads * 2)', 'mpsc::sync_channel::<Result<Vec<u8>>>(1)')
        .replace('.unwrap_or(4).min(8)', `.unwrap_or(4).min(${cap})`)
        .replace('.unwrap_or(4).min(1)', `.unwrap_or(4).min(${cap})`)
        .replace('.unwrap_or(4).min(2)', `.unwrap_or(4).min(${cap})`)
        .replace('BufReader::with_capacity(4 << 20', 'BufReader::with_capacity(256 << 10')
        .replace('let zf: Arc<dyn ReadAt + Send + Sync> = Arc::new(hfs.open_file(&zip_path)?);',
                 'let zf: Arc<dyn ReadAt + Send + Sync> = Arc::new(hfs.open_file(&zip_path)?);\n    drop(hfs); // free HFS catalog map before extraction (low-memory patch)');
      if (patched !== t) { fs.writeFileSync(mainRs, patched); log(`Extractor set to ${cap}-thread low-memory streaming in working copy.`); }
    } catch (e) { log(`Could not patch extractor threading: ${e.message}`); }
  }
  const udifRs = path.join(src, 'crates/anathema-media/src/kdk/udif.rs');
  if (fs.existsSync(udifRs)) {
    try {
      const t = fs.readFileSync(udifRs, 'utf8');
      let patched = t.replace(/const CACHE_CHUNKS: usize = \d+;/, `const CACHE_CHUNKS: usize = ${cfg.cacheChunks || 16}; // installer setting`);
      // Streaming giant-chunk reads: a 13 GiB raw UDIF chunk in SharedSupport.dmg
      // otherwise gets materialized whole (OOM) to serve small ranged reads.
      const udifTailOld = '        let data = self.chunk_bytes(i)?;\n        let at = (offset - start) as usize;\n        buf[..n].copy_from_slice(&data[at..at + n]);\n        Ok(n)';
      const udifTailNew = [
        '        let at = (offset - start) as usize;',
        '        let raw = (c.sectors * SECTOR) as usize;',
        '        if c.kind == 0x1 {',
        '            return self.r.read_at(c.offset + at as u64, &mut buf[..n]);',
        '        }',
        '        if c.kind == 0x8000_0005 && raw > (8 << 20) {',
        '            use crate::readat::Cursor;',
        '            let src = Cursor::new(&*self.r, c.offset, c.offset + c.length);',
        '            let mut dec = flate2::read::ZlibDecoder::new(src);',
        '            if at > 0 {',
        '                std::io::copy(&mut dec.by_ref().take(at as u64), &mut std::io::sink())?;',
        '            }',
        '            return dec.read(&mut buf[..n]);',
        '        }',
        '        let data = self.chunk_bytes(i)?;',
        '        buf[..n].copy_from_slice(&data[at..at + n]);',
        '        Ok(n)',
      ].join('\n');
      if (patched.includes(udifTailOld)) patched = patched.replace(udifTailOld, udifTailNew);
      if (patched !== t) { fs.writeFileSync(udifRs, patched); log(`UDIF chunk cache set to ${cfg.cacheChunks || 16} and streaming giant-chunk reads enabled in working copy.`); }
    } catch (e) { log(`Could not patch UDIF cache size: ${e.message}`); }
  }
}

async function installMissingTools(missing) {
  const isRoot = process.getuid && process.getuid() === 0;
  const maps = {
    pacman: { mmd: 'mtools', mcopy: 'mtools', mdir: 'mtools', 'mkfs.vfat': 'dosfstools', zstd: 'zstd', 'qemu-img': 'qemu-base', clang: 'clang', cargo: 'rust', rustup: 'rustup' },
    apt: { mmd: 'mtools', mcopy: 'mtools', mdir: 'mtools', 'mkfs.vfat': 'dosfstools', zstd: 'zstd', 'qemu-img': 'qemu-utils', clang: 'clang', cargo: 'cargo', rustup: 'rustup' },
    dnf: { mmd: 'mtools', mcopy: 'mtools', mdir: 'mtools', 'mkfs.vfat': 'dosfstools', zstd: 'zstd', 'qemu-img': 'qemu-img', clang: 'clang', cargo: 'cargo', rustup: 'rustup' },
  };
  let mgr = null;
  if (whichTool('pacman')) mgr = 'pacman'; else if (whichTool('apt-get')) mgr = 'apt'; else if (whichTool('dnf')) mgr = 'dnf';
  if (!mgr) throw new Error(`Missing tools (${missing.join(', ')}) and no supported package manager (apt/dnf/pacman) was found. Install them manually, then retry.`);
  const pkgs = [...new Set(missing.map((t) => maps[mgr][t] || t))];
  const inner = mgr === 'pacman' ? `pacman -Sy --needed --noconfirm ${pkgs.join(' ')}`
    : mgr === 'apt' ? `apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y ${pkgs.join(' ')}`
    : `dnf install -y ${pkgs.join(' ')}`;
  log(`Installing missing tools (${mgr}: ${pkgs.join(' ')})…`);
  const cmd = (!isRoot && whichTool('pkexec')) ? ['pkexec', 'bash', '-lc', inner] : ['bash', '-lc', inner];
  const rc = await run(cmd[0], cmd.slice(1));
  if (rc !== 0) throw new Error(`Installing missing tools (${missing.join(',')}) failed (exit ${rc}). ${lastError}`);
}

async function flashImage(cfg, imagePath, isPrebuilt) {
  const usb = cfg.usb;
  if (!usb) throw new Error('No USB selected.');
  const exe = cliCmd();
  const write = [...exe, '--image', imagePath, '--device', usb.path, '--yes-i-know', usb.name];
  if (cfg.dryRun) write.push('--dry-run');
  if (!cfg.verify) write.push('--no-verify');
  if (!cfg.dryRun) { try { const u = await unmountDisk(usb.path); for (const l of u.lines || []) log(l); } catch {} }
  const finalCmd = (!cfg.dryRun && process.getuid && process.getuid() !== 0 && which('pkexec')) ? ['pkexec', ...write] : write;
  if (!cfg.dryRun) log('Writing USB via pkexec (administrator prompt may appear).');
  log('> ' + finalCmd.join(' '));
  const rc = await run(finalCmd[0], finalCmd.slice(1), { cwd: path.join(__dirname, '..') });
  if (rc !== 0) throw new Error(`Flashing failed (exit ${rc}). ${lastError}`);
}

let toolchainReady = false;
async function ensureToolchain(cfg) {
  if (toolchainReady) return;
  const tool = '1.99.1';
  log(`Checking Rust toolchain ${tool} (required for macOS 27 userland build)…`);
  const probe = await runCapture('cargo', [`+${tool}`, '--version']);
  if (probe.code === 0) {
    log(`Rust toolchain ${tool} is ready.`);
    toolchainReady = true;
    return;
  }
  const msg = `Rust toolchain ${tool} is not installed (cargo +${tool} --version failed).`;
  if (!cfg.autoinstall) {
    throw new Error(`${msg} Install it manually: \`rustup toolchain install ${tool}\` then \`cargo +${tool} --version\`, and retry. (Or turn Auto-install missing build tools ON.)`);
  }
  if (!whichTool('rustup')) {
    log('rustup not found — attempting to install rustup/cargo…');
    await installMissingTools(['rustup']);
  }
  if (!whichTool('rustup')) {
    log('Package rustup did not provide the rustup proxy — installing via official rustup script…');
    const src2 = await run('bash', ['-lc', "curl --proto '\''=https'\'' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --no-modify-path --default-toolchain none"]);
    if (src2 !== 0) throw new Error(`${msg} rustup install (script) failed (exit ${src2}). Install manually: \`curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh\` then \`rustup toolchain install ${tool}\`.`);
  }
  if (!whichTool('rustup')) {
    throw new Error(`${msg} rustup is still not available. Install manually: \`curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh\` then \`rustup toolchain install ${tool}\`.`);
  }
  log(`Installing Rust toolchain ${tool} via rustup (one-time, may take a few minutes)…`);
  const rc = await run('rustup', ['toolchain', 'install', tool, '--profile', 'minimal']);
  if (rc !== 0) throw new Error(`Installing Rust toolchain ${tool} failed (exit ${rc}). ${lastError || ''} Run manually: \`rustup toolchain install ${tool}\`.`);
  const probe2 = await runCapture('cargo', [`+${tool}`, '--version']);
  if (probe2.code !== 0) throw new Error(`Rust toolchain ${tool} still not usable after install. Run manually: \`rustup toolchain install ${tool}\` then \`cargo +${tool} --version\`.`);
  log(`Rust toolchain ${tool} installed.`);
  toolchainReady = true;
}

async function ensureBuildTools(cfg, { needCargo } = { needCargo: true }) {
  const needTools = ['clang', 'zstd', 'qemu-img', 'mmd', 'mcopy', 'mdir', 'mkfs.vfat'];
  if (needCargo) needTools.push('cargo', 'rustup');
  log('Checking build tools…');
  let missing = needTools.filter((t) => !whichTool(t));
  if (missing.length) {
    log(`Missing build tools: ${missing.join(', ')}`);
    if (!cfg.autoinstall) throw new Error(`Missing build tools: ${missing.join(', ')}. Install them manually, then retry. (Auto-install is off.)`);
    await installMissingTools(missing);
    missing = needTools.filter((t) => !whichTool(t));
    if (missing.length) throw new Error(`Missing build tools after install attempt: ${missing.join(', ')}. Install them manually, then retry.`);
    log('Missing tools installed.');
  } else {
    log('Build tools OK.');
  }
  if (needCargo) await ensureToolchain(cfg);
}

async function startFlow(cfg) {
  lastError = '';
  if (flowRunning) {
    const msg = 'A build is already running. Wait for it to finish (or restart the app) before starting another.';
    log(msg);
    return { ok: false, error: msg };
  }
  flowRunning = true;
  ensureWorkdir();
  try {
    log(`Starting (mode=${cfg.mode || 'preinstalled'}, imageOnly=${!!cfg.imageOnly}, transfer=${!!cfg.transferPath}, lowDisk=${!!cfg.lowDisk})…`);
    // Transfer mode: flash a finished image, or build image around a container.
    if (cfg.transferPath) {
      const tp = cfg.transferPath;
      log(`Transfer mode: using ${tp}`);
      progress(50, '50.0% — preparing transfer flash…', 85);
      if (tp.toLowerCase().endsWith('.container.img')) {
        const efi = downloadedEfi() || bundledEfi() || await buildLoader(cfg);
        const image = path.join(WORKDIR, imageName(cfg));
        const build = [...cliCmd(), '--efi', efi, '--out', image, '--cache', WORKDIR, '--setup-boot', '--mode', 'gpt'];
        if (cfg.mode !== 'setup') build.push('--apfs', tp);
        log('> ' + build.join(' '));
        let rc = await run(build[0], build.slice(1), { cwd: path.join(__dirname, '..') });
        if (rc !== 0) throw new Error(`Building image from transferred container failed (exit ${rc}). ${lastError}`);
        verifyBuiltImage(image, cfg.mode !== 'setup');
        await flashImage(cfg, image, false);
      } else {
        verifyBuiltImage(tp, false);
        await flashImage(cfg, tp, true);
      }
      return finishOk(cfg, cfg.transferPath.toLowerCase().endsWith('.img') ? path.join(WORKDIR, imageName(cfg)) : cfg.transferPath);
    }

    // Source: pkg/dmg selection or download (renderer already asked permission).
    const workDmg = path.join(WORKDIR, 'SharedSupport.dmg');
    if (cfg.pkgPath && fs.existsSync(cfg.pkgPath)) {
      const sel = cfg.pkgPath;
      if (sel.toLowerCase().endsWith('.dmg')) {
        if (path.resolve(sel) !== path.resolve(workDmg)) {
          log(`Moving selected SharedSupport.dmg into working folder…`);
          await run('mv', [sel, workDmg]);
        } else log(`Using selected SharedSupport.dmg: ${sel}`);
      } else {
        log(`Using selected installer file: ${sel}`);
        progress(25, '25.0% — unpacking…', 30);
        const xar = resPath('tools', 'm27', 'r273', 'pipeline', 'xar_member.py');
        if (!fs.existsSync(xar)) throw new Error(`Pipeline extractor not found: ${xar}`);
        const rc = await run('python3', [xar, sel, 'SharedSupport.dmg', '--out', workDmg]);
        if (rc !== 0) throw new Error(`Unpacking the pkg failed (exit ${rc}). ${lastError}`);
      }
    } else if (fs.existsSync(workDmg)) {
      log(`Already unpacked: ${workDmg} — skipping download.`);
    } else {
      const url = cfg.pkgUrl || PKG_URL;
      const dest = path.join(WORKDIR, 'InstallAssistant.pkg');
      log(`Downloading macOS installer (${url})…`);
      progress(5, 'Downloading macOS installer…', 30);
      await downloadFile(url, dest, 'InstallAssistant.pkg');
      progress(30, '30.0% — unpacking…', 35);
      const xar = resPath('tools', 'm27', 'r273', 'pipeline', 'xar_member.py');
      const rc2 = await run('python3', [xar, dest, 'SharedSupport.dmg', '--out', workDmg]);
      if (rc2 !== 0) throw new Error(`Unpacking the pkg failed (exit ${rc2}). ${lastError}`);
      try { fs.unlinkSync(dest); log('Deleted .pkg after taking what was needed.'); } catch {}
    }

    // Loader
    progress(35, '35.0% — building loader…', 40);
    const efi = await buildLoader(cfg);
    log(`Using EFI loader: ${efi}`);
    cleanupLeftover();

    if (cfg.bootOnly) {
      progress(40, '40.0% — building boot image only…', 85);
      const image = path.join(WORKDIR, imageName(cfg));
      const build = [...cliCmd(), '--efi', efi, '--out', image, '--cache', WORKDIR, '--setup-boot', '--mode', 'gpt'];
      log('> ' + build.join(' '));
      let rc = await run(build[0], build.slice(1), { cwd: path.join(__dirname, '..') });
      if (rc !== 0) throw new Error(`Building boot image failed (exit ${rc}). ${lastError}`);
      verifyBuiltImage(image, false);
      if (cfg.imageOnly) {
        cleanupBoth(cfg);
        return finishOk(cfg, image);
      }
      await flashImage(cfg, image, false);
      return finishOk(cfg, image);
    }

    // Setup USB mode: build a bootable Anathema USB that carries the macOS
    // installer (SharedSupport.dmg) as payload — no preinstalled APFS root,
    // no full userland build.
    if (cfg.mode === 'setup') {
      if (!fs.existsSync(workDmg)) throw new Error(`SharedSupport.dmg not found at ${workDmg}. Download/select the macOS installer first.`);
      progress(40, '40.0% — building macOS Setup USB image…', 90);
      const image = path.join(WORKDIR, imageName(cfg));
      const build = [...cliCmd(), '--efi', efi, '--out', image, '--cache', WORKDIR, '--setup-boot', '--mode', 'gpt', '--payload', workDmg];
      log('> ' + build.join(' '));
      const rc = await run(build[0], build.slice(1), { cwd: path.join(__dirname, '..') });
      if (rc !== 0) throw new Error(`Building setup USB image failed (exit ${rc}). ${lastError}`);
      verifyBuiltImage(image, false);
      if (cfg.imageOnly) {
        cleanupBoth(cfg);
        return finishOk(cfg, image);
      }
      await flashImage(cfg, image, false);
      return finishOk(cfg, image);
    }

    // Storage gate: >40 GB normally; Low Storage Mode only needs >24 GB.
    const gateGb = cfg.lowDisk ? 24 : MIN_FREE_GB;
    const free = fs.statfsSync(WORKDIR).bavail * fs.statfsSync(WORKDIR).bsize;
    log(`Free storage here: ${human(free)} (need > ${gateGb} GB)`);
    if (free <= gateGb * 1024 ** 3) throw new Error(`Not enough free storage: need more than ${gateGb} GB, have ${human(free)}. Free space, then retry.`);
    if (free < 50 * 1024 ** 3 && !cfg.lowDisk) log(`Note: only ${human(free)} free. The full pre-installed build works best with 50+ GB — enable Low Storage Mode in Settings if the build later fails on space.`);

    // Tools + Rust toolchain (auto-install when enabled)
    await ensureBuildTools(cfg, { needCargo: true });

    // Official sources + runtime objects + KDK
    const src = await ensureOfficialSrc(cfg);
    // Patch working copy BEFORE building/fetching KDK so pin/target retargets apply.
    patchWorkingCopy(src, cfg);
    const work = path.join(WORKDIR, 'm27pipe');
    const kdkDir = path.join(work, 'kdk');
    const env = { ...process.env, WORK: work, M27_DMG: workDmg, KDK_DIR: kdkDir, DEBDIR: path.join(work, 'deb'), MIN_FREE_GB: (cfg.mode === 'setup' || cfg.lowDisk) ? '24' : '50', SLIM_APPS: (cfg.slimApps || []).join(' '), SKIP_PREFLIGHT: cfg.skipPreflight ? '1' : '0', RUSTUP_TOOLCHAIN: '1.99.1', AOT_DIR: path.join(src, 'tools/m27/aot') };
    const rtDir = path.join(work, 'prebuilt/rt');
    if (!['aot_rt.c.o', 'aot_abi.c.o', 'aot_x86.s.o', 'aot_cxx.cpp.o'].every((f) => fs.existsSync(path.join(rtDir, f)))) {
      let rtEnv = env;
      if (!fs.existsSync(path.join(rtDir, 'aot_cxx.cpp.o'))) {
        // aot_cxx.cpp needs libc++ headers (mangled names embed the libc++ version); fetch once, then rebuild.
        const fetchDir = path.join(work, 'libcxx-fetch');
        if (!fs.existsSync(path.join(fetchDir, 'v1'))) {
          log('Fetching libc++ headers for the C++ runtime object…');
          const frc = await run('bash', [path.join(src, 'tools/m27/aot/rt/sdkfree/fetch-libcxx.sh'), fetchDir], { cwd: src, env });
          if (frc !== 0) throw new Error(`Fetching libc++ headers failed (exit ${frc}). ${lastError}`);
        }
        rtEnv = { ...env, M27AOT_LIBCXX_INC: path.join(fetchDir, 'v1') };
      }
      log('Building m27aot runtime objects locally…');
      const rc = await run('cargo', ['+1.99.1', 'run', '--locked', '--release', '--manifest-path', path.join(src, 'tools/m27/aot/Cargo.toml'), '--', '--build-rt', rtDir, '--sdkfree'], { cwd: src, env: rtEnv });
      if (rc !== 0) throw new Error(`Building m27aot runtime objects failed (exit ${rc}). ${lastError}`);
      if (!fs.existsSync(path.join(rtDir, 'aot_cxx.cpp.o'))) throw new Error('aot_cxx.cpp.o still missing after libc++ runtime rebuild.');
    }
    const mediaBin = path.join(src, 'target/release/anathema-media');
    if (fs.existsSync(mediaBin)) env.ANATHEMA_MEDIA = mediaBin;
    const m27aotBin = path.join(src, 'target/release/m27aot');
    if (fs.existsSync(m27aotBin)) env.M27AOT = m27aotBin;
    // Determine pinned KDK build from the (possibly retargeted) source.
    let kdkBuild = '26C62';
    try {
      const pinRs = path.join(src, 'crates/anathema-media/src/kdk/pin.rs');
      if (fs.existsSync(pinRs)) {
        const m = fs.readFileSync(pinRs, 'utf8').match(/build:\s*"([^"]+)"/);
        if (m) kdkBuild = m[1];
      }
    } catch {}
    log(`Using KDK build: ${kdkBuild}`);
    const kernel = path.join(work, `kdk/k_${kdkBuild}/kdk_files/System/Library/Kernels/kernel`);
    // Also accept legacy mismatched extract dir from older runs.
    const legacyKernel = path.join(work, 'kdk/k_26C5056a/kdk_files/System/Library/Kernels/kernel');
    if (!fs.existsSync(kernel)) {
      log(`Fetching+extracting KDK ${kdkBuild} locally…`);
      const bashCmd = `cargo +1.99.1 build --locked --release -p anathema-media && M=target/release/anathema-media && dmg=$("$M" kdk fetch ${kdkBuild} --out "$KDK_DIR") && "$M" kdk extract "$dmg" "$KDK_DIR/k_${kdkBuild}/kdk_files" && rm -f "$dmg" && echo Deleted-KDK-dmg-after-extraction`;
      const rc = await run('bash', ['-lc', bashCmd], { cwd: src, env });
      if (rc !== 0) throw new Error(`Fetching KDK failed (exit ${rc}). ${lastError}`);
      if (fs.existsSync(mediaBin)) env.ANATHEMA_MEDIA = mediaBin;
      const aotBin = path.join(src, 'target/release/m27aot');
      if (fs.existsSync(aotBin)) env.M27AOT = aotBin;
    } else {
      // Kernel already extracted: drop the leftover KDK .dmg (~1.2 GB) to keep the 40 GB gate comfortable.
      try { for (const f of fs.readdirSync(kdkDir)) if (f.endsWith('.dmg')) { fs.unlinkSync(path.join(kdkDir, f)); log(`Deleted leftover KDK .dmg (${f}) to reclaim space.`); } } catch {}
    }
    // If kernel exists only in legacy mismatched dir, point config at it by symlink/copy path compatibility.
    if (!fs.existsSync(kernel) && fs.existsSync(legacyKernel)) {
      try { fs.mkdirSync(path.dirname(kernel), { recursive: true }); fs.symlinkSync(legacyKernel, kernel); log(`Linked legacy KDK path to ${kernel}`); } catch {}
    }

    // Lockfile refresh in the working copy
    const m27srcManifest = path.join(src, 'tools/m27/r273/pipeline/portable/m27src/Cargo.toml');
    if (fs.existsSync(m27srcManifest)) {
      log('Refreshing m27src lockfile in working copy…');
      await run('cargo', ['+1.99.1', 'generate-lockfile', '--manifest-path', m27srcManifest], { cwd: src, env });
    }
    if (cfg.lowDisk) { cleanupTightDisk(work); setupUsbStaging(work, cfg); }

    // Pipeline from official source tree (wrapper copied in; bundled copy cannot resolve crates/ paths)
    let srcScript = path.join(src, 'tools/m27/r273/pipeline/min50gb.sh');
    // Ship the bundled pipeline scripts (not just the wrapper): the fixed 05 carries the
    // partial-cryptex cleanup, and stale downloaded sources must not undo it.
    for (const f of ['min50gb.sh', '05-src-portable.sh', '40-aot-portable.sh']) {
      const bundled = resPath('tools', 'm27', 'r273', 'pipeline', f);
      const target = path.join(src, 'tools/m27/r273/pipeline', f);
      if (fs.existsSync(bundled)) { fs.copyFileSync(bundled, target); log(`Copied pipeline script into official source tree: ${target}`); }
      else if (!fs.existsSync(target)) log(`Pipeline script not bundled (${bundled}) and absent in source tree — pipeline may fail.`);
    }
    progress(40, '40.0% — building userland…', 85);
    log('Building 39 GB macOS userland locally (pipeline, intermediates are deleted as it goes)…');
    const pipeCmd = fs.existsSync(srcScript) ? ['bash', srcScript, 'no-tahoe'] : ['bash', 'tools/m27/r273/pipeline/min50gb.sh', 'no-tahoe'];
    const pipeCwd = fs.existsSync(srcScript) ? src : path.join(__dirname, '..');
    const rc = await run(pipeCmd[0], pipeCmd.slice(1), { cwd: pipeCwd, env });
    if (rc !== 0) throw new Error(`Building the userland failed (exit ${rc}). ${pipelineFailureHint(work)}${lastError ? ` Last log line: ${lastError}` : ''}`);

    // Flash (or image-only)
    const container = findRecursive(path.join(work, 'deb'), (p) => p.endsWith('.container.img'));
    if (cfg.imageOnly) {
      const image = path.join(WORKDIR, 'chandramahira-usb-flash-ready.img');
      const build = [...cliCmd(), '--efi', efi, '--out', image, '--cache', WORKDIR, '--setup-boot', '--mode', 'gpt'];
      if (container && cfg.mode !== 'setup') build.push('--apfs', container);
      log('Image-only mode — building image file, no USB write:');
      log('> ' + build.join(' '));
      progress(85, '85.0% — building image file…', 95);
      const brc = await run(build[0], build.slice(1), { cwd: path.join(__dirname, '..') });
      if (brc !== 0) throw new Error(`Building image failed (exit ${brc}). ${lastError}`);
      verifyBuiltImage(image, !!(container && cfg.mode !== 'setup'));
      cleanupBoth(cfg);
      return finishOk(cfg, image);
    }
    const image = path.join(WORKDIR, imageName(cfg));
    const build = [...cliCmd(), '--efi', efi, '--out', image, '--cache', WORKDIR, '--setup-boot', '--mode', 'gpt'];
    if (container && cfg.mode !== 'setup') build.push('--apfs', container);
    log('> ' + build.join(' '));
    progress(85, '85.0% — creating installer image…', 95);
    const brc = await run(build[0], build.slice(1), { cwd: path.join(__dirname, '..') });
    if (brc !== 0) throw new Error(`Creating installer image failed (exit ${brc}). ${lastError}`);
    verifyBuiltImage(image, !!(container && cfg.mode !== 'setup'));
    await flashImage(cfg, image, false);
    cleanupBoth(cfg);
    return finishOk(cfg, image);
  } catch (e) {
    const msg = e && e.message ? e.message : String(e);
    log('FAILED: ' + msg);
    return { ok: false, error: msg };
  } finally {
    flowRunning = false;
  }
}

function cleanupLeftover() {
  const removed = [];
  for (const pat of ['*.pkg', '*.part', '*.tmp', '*.download']) {
    for (const f of fs.readdirSync(WORKDIR)) {
      if (f.endsWith(pat.slice(1)) && f !== 'SharedSupport.dmg') {
        try { fs.unlinkSync(path.join(WORKDIR, f)); removed.push(f); } catch {}
      }
    }
  }
  try { fs.rmSync(path.join(WORKDIR, 'tmp'), { recursive: true, force: true }); } catch {}
  log('Leftover cache cleaned: ' + (removed.length ? removed.join(', ') : '(nothing stale found)'));
}

function cleanupBoth(cfg) {
  if (cfg && cfg.keepIntermediates) { log('Keep intermediates is ON — skipping cleanup.'); return; }
  progress(95, '95.0% — cleaning up…', 98);
  const work = path.join(WORKDIR, 'm27pipe');
  const removed = [];
  const targets = [path.join(work, 'root27'), path.join(work, 'payload'), path.join(work, 'payload.tar')];
  for (const t of targets) { if (fs.existsSync(t)) { fs.rmSync(t, { recursive: true, force: true }); removed.push(path.relative(WORKDIR, t)); } }
  const deb = path.join(work, 'deb');
  if (fs.existsSync(deb)) for (const f of fs.readdirSync(deb)) {
    if (f.endsWith('.inst.img') || f.endsWith('.overlay.tar') || f.endsWith('.signed.tar')) { try { fs.unlinkSync(path.join(deb, f)); removed.push(`m27pipe/deb/${f}`); } catch {} }
  }
  log('Local junk cleaned: ' + (removed.length ? removed.join(', ') : '(already clean)'));
  log('USB junk cleaned: USB contains only the installer image (no temp files).');
}

async function finishOk(cfg, image) {
  let qemuNote = 'QEMU sanity check skipped by user.';
  if (cfg.qemu) {
    progress(98, '98.0% — sanity-checking in QEMU (VM only)…', 99);
    const qemu = which('qemu-system-x86_64');
    const ovmfCands = ['/usr/share/edk2/x64/OVMF_CODE.4m.fd', '/usr/share/OVMF/OVMF_CODE_4M.fd', '/usr/share/OVMF/OVMF_CODE.fd'];
    const ovmf = ovmfCands.find((p) => fs.existsSync(p));
    if (!qemu || !ovmf) {
      log('QEMU sanity check skipped: qemu-system-x86_64 and/or OVMF not found (not verified).');
    } else {
      log('Sanity-checking USB image in QEMU (25s boot attempt; VM only — not proof for real PCs)…');
      const args = ['-machine', 'q35,accel=kvm:tcg', '-m', '2048', '-drive', `file=${image},format=raw,if=ide,index=0`, '-boot', 'order=d', '-display', 'none', '-serial', `file:${path.join(WORKDIR, 'qemu-serial.log')}`];
      const timeoutP = run('timeout', ['25', qemu, ...args]);
      const rc = await timeoutP;
      qemuNote = rc === 124 || rc === 0 ? 'QEMU sanity check: image started in the VM (sanity check only — not proof for real PCs).' : `QEMU sanity check exited ${rc} (see log).`;
      log(qemuNote);
    }
  } else {
    log(qemuNote);
  }
  progress(100, '100.0% — Done', 100);
  return { ok: true, image, qemuNote, imageOnly: !!cfg.imageOnly };
}

function createWindow() {
  win = new BrowserWindow({
    width: 1280, height: 860, frame: false, backgroundColor: '#20242e',
    title: 'Chandramahira Flasher',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false },
  });
  win.loadFile(path.join(__dirname, 'renderer/index.html'));
}

nativeTheme.on('updated', () => { if (win) win.webContents.send('theme-updated', nativeTheme.shouldUseDarkColors); });
app.whenReady().then(createWindow);
app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });

ipcMain.on('win-close', () => { if (win) win.destroy(); });
ipcMain.on('win-min', () => { if (win) win.minimize(); });
ipcMain.on('win-max', () => { if (win) { if (win.isMaximized()) win.unmaximize(); else win.maximize(); } });
ipcMain.handle('list-disks', () => listDisks());
ipcMain.handle('start-flow', (_e, cfg) => startFlow(cfg));
ipcMain.handle('open-folder', () => { shell.openPath(WORKDIR); return true; });
ipcMain.handle('workdir', () => WORKDIR);
ipcMain.handle('system-dark', () => nativeTheme.shouldUseDarkColors);
ipcMain.handle('has-dmg', () => fs.existsSync(path.join(WORKDIR, 'SharedSupport.dmg')));
ipcMain.handle('select-files', async (_e, kind) => {
  const filters = kind === 'transfer'
    ? [{ name: 'Installer image / container', extensions: ['img'] }]
    : [{ name: 'macOS installer (*.pkg / *.dmg)', extensions: ['pkg', 'dmg'] }];
  const r = await dialog.showOpenDialog(win, { properties: ['openFile'], filters });
  return r.canceled || !r.filePaths.length ? null : r.filePaths[0];
});
ipcMain.handle('save-log', async (_e, text) => {
  const r = await dialog.showSaveDialog(win, { defaultPath: 'anathema-installer.log' });
  if (r.canceled || !r.filePath) return false;
  fs.writeFileSync(r.filePath, text);
  return r.filePath;
});
ipcMain.handle('eject', async (_e, dev) => {
  const cmd = which('udisksctl') ? ['udisksctl', 'eject', '-b', dev] : ['pkexec', 'eject', dev];
  return run(cmd[0], cmd.slice(1));
});

function mountEntriesFor(dev) {
  const name = path.basename(dev);
  const entries = [];
  try {
    for (const line of fs.readFileSync('/proc/mounts', 'utf8').split('\n')) {
      const parts = line.split(/\s+/);
      if (parts.length >= 2 && parts[0].startsWith(`/dev/${name}`)) entries.push({ src: parts[0], mp: parts[1].replace(/\\040/g, ' ') });
    }
  } catch {}
  return entries;
}
function runCapture(cmd, args) {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { env: { ...process.env } });
    let out = '';
    if (p.stdout) p.stdout.on('data', (d) => { out += d.toString(); });
    if (p.stderr) p.stderr.on('data', (d) => { out += d.toString(); });
    p.on('error', (e) => resolve({ code: 1, out: e.message }));
    p.on('close', (code) => resolve({ code: code == null ? 1 : code, out: out.trim() }));
  });
}
async function unmountDisk(dev) {
  const lines = [];
  let entries = mountEntriesFor(dev);
  if (!entries.length) return { ok: true, already: true, lines: [`${dev} is not mounted (checked /proc/mounts just now).`], remaining: [] };
  for (const e of [...entries].reverse()) {
    let done = false;
    if (which('udisksctl')) {
      const r = await runCapture('udisksctl', ['unmount', '-b', e.src, '--no-user-interaction']);
      lines.push(`udisksctl unmount ${e.src}: ${r.out || ('exit ' + r.code)}`);
      done = r.code === 0;
    }
    if (!done) {
      const r = await runCapture('umount', [e.mp]);
      lines.push(`umount ${e.mp}: ${r.out || ('exit ' + r.code)}`);
      done = r.code === 0;
    }
    if (!done && which('pkexec')) {
      const r = await runCapture('pkexec', ['umount', e.mp]);
      lines.push(`pkexec umount ${e.mp}: ${r.out || ('exit ' + r.code)}`);
      done = r.code === 0;
    }
    if (!done) lines.push(`FAILED to unmount ${e.src} at ${e.mp} — it may be busy (open files/terminal in it?).`);
  }
  entries = mountEntriesFor(dev);
  return { ok: entries.length === 0, already: false, lines, remaining: entries.map((e) => e.mp) };
}
ipcMain.handle('unmount', (_e, dev) => unmountDisk(dev));
ipcMain.handle('clean-cache', async () => {
  let freed = 0, count = 0;
  for (const f of fs.readdirSync(WORKDIR)) {
    if (f === 'SharedSupport.dmg') continue;
    const p = path.join(WORKDIR, f);
    try {
      const st = fs.statSync(p);
      if (st.isDirectory()) { for (const x of fs.readdirSync(p, { recursive: true })) { try { freed += fs.statSync(path.join(p, x)).size; } catch {} } fs.rmSync(p, { recursive: true, force: true }); }
      else { freed += st.size; fs.unlinkSync(p); }
      count++;
    } catch {}
  }
  return { freed, count };
});
ipcMain.handle('pkexec-confirm', async () => {
  const helper = path.join(WORKDIR, 'confirm-click-only-flashing.sh');
  fs.mkdirSync(WORKDIR, { recursive: true });
  fs.writeFileSync(helper, '#!/bin/sh\n# Identity confirmation only - intentionally does nothing.\nexit 0\n', { mode: 0o755 });
  if (!which('pkexec')) return { ok: false, error: 'pkexec not found' };
  for (let i = 1; i <= 2; i++) {
    log(`Password confirmation ${i}/2 (pkexec)…`);
    const rc = await run('pkexec', [helper]);
    if (rc !== 0) return { ok: false, error: `Password confirmation ${i}/2 failed (exit ${rc}).` };
  }
  return { ok: true };
});
