#!/usr/bin/env node
/**
 * Prepare the tested native parser dependencies for installation and publication.
 *
 * A dependency's npm overrides do not apply in a consumer project. Several
 * ABI-compatible grammars still advertise older runtime peers, so bundling
 * alone leaves an invalid dependency tree. Admit only the runtime version we
 * tested, in only the audited manifests below. Audited upstream Linux
 * binaries and the JavaScript grammar correction are installed before packing.
 */
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { isNapiSharedObject } = require('./arm64-prebuild.cjs');

const RUNTIME = '0.25.1';
// Upstream metadata is an input to validate, never the peer range we ship.
const AUDITED_PEERS = new Map([
  ['@eagleoutice/tree-sitter-r@1.1.2', '^0.21.0'],
  ['tree-sitter-c@0.23.6', '^0.22.1'],
  ['tree-sitter-cpp@0.23.4', '^0.21.1'],
  ['tree-sitter-java@0.23.5', '^0.21.1'],
  ['tree-sitter-php@0.24.2', '^0.22.4'],
  ['tree-sitter-ruby@0.23.1', '^0.21.1'],
  ['tree-sitter-rust@0.24.0', '^0.22.1'],
  ['tree-sitter-javascript@0.23.1', '^0.21.1'],
  ['tree-sitter-typescript-next@0.25.7', '^0.25.0'],
]);
// The runtime's Linux prebuilds need a newer libstdc++ than Ubuntu 22.04 and
// Debian 12 provide (#4165). The grammars put x86-64 bytes in linux-arm64.
// Keep the replacement set explicit: upstream upgrades require a new audit.
const REPAIRS = new Set([
  'tree-sitter@0.25.1/linux-arm64',
  'tree-sitter@0.25.1/linux-x64',
  'tree-sitter-cpp@0.23.4/linux-arm64',
  'tree-sitter-java@0.23.5/linux-arm64',
  'tree-sitter-ruby@0.23.1/linux-arm64',
  'tree-sitter-javascript@0.23.1/linux-arm64',
]);
// The direct grammar needs IdentifierName in module exports on every host.
// Keep this distinct from the Linux-only architecture repair for nested 0.23.1.
const JAVASCRIPT = 'tree-sitter-javascript@0.25.0';
const JAVASCRIPT_HASHES = new Map([
  ['linux-x64', '5eee4838fa921e4dd239fdad032c44c997a29b9f56e9b4d4464e72f217e1f73a'],
  ['linux-arm64', '4c7ccbe4770dcf5a04a7c6a568f5ed119c456ad47298481281a06d5062242e2b'],
  ['darwin-x64', 'ebbc5faf55956fb350d9d8dd6845b359492f8237bab93cab605f3dd1e0250eff'],
  ['darwin-arm64', '27b0f8be67ed004b933db9ab28e036ba7b4d3c9119023186c6406c41fee5b37e'],
  ['win32-x64', '25cddefc61249e5f67ec429df6bcfd59d1e76bf56d2398db213265f4826e44a3'],
  ['win32-arm64', '023dfe3812c0312421820e30ed47a79b4e5655a15b2baf8f0ce5e91fffe6b7d9'],
]);
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

function readBinary(file, slot, sha256) {
  const bytes = fs.readFileSync(file);
  if (createHash('sha256').update(bytes).digest('hex') !== sha256) {
    throw new Error(`Bundled prebuild checksum mismatch: ${slot}`);
  }
  return bytes;
}

// Maps each repaired `name@version` to its replacement binaries by tuple.
function readRepairs(packageRoot) {
  const root = path.join(packageRoot, 'prebuilds', 'bundled');
  const manifest = readJson(path.join(root, 'manifest.json'));
  if (
    manifest.schemaVersion !== 2 ||
    !Array.isArray(manifest.packages) ||
    manifest.packages.length !== REPAIRS.size
  ) {
    throw new Error('Invalid bundled prebuild manifest');
  }
  const repairs = new Map();
  for (const entry of manifest.packages) {
    const identity = `${entry.name}@${entry.version}`;
    const slot = `${identity}/${entry.tuple}`;
    const binaries = repairs.get(identity) ?? new Map();
    if (
      !REPAIRS.has(slot) ||
      binaries.has(entry.tuple) ||
      entry.file !== `${slot}/${entry.name}.node`
    ) {
      throw new Error(`Unexpected bundled prebuild: ${slot}`);
    }
    const bytes = readBinary(path.join(root, entry.file), slot, entry.sha256);
    if (!isNapiSharedObject(bytes, entry.tuple)) {
      throw new Error(`Bundled prebuild has the wrong format or architecture: ${slot}`);
    }
    repairs.set(identity, binaries.set(entry.tuple, bytes));
  }
  const javascript = new Map();
  for (const [tuple, sha256] of JAVASCRIPT_HASHES) {
    const file = path.join(root, JAVASCRIPT, tuple, 'tree-sitter-javascript.node');
    javascript.set(tuple, readBinary(file, `${JAVASCRIPT}/${tuple}`, sha256));
  }
  return repairs.set(JAVASCRIPT, javascript);
}

// Package managers can hard-link installed files to their shared store.
// Replace only this installation's directory entry and leave the store intact.
function writePreparedFile(target, bytes) {
  if (fs.readFileSync(target).equals(bytes)) return;
  const work = fs.mkdtempSync(path.join(path.dirname(target), '.gitnexus-'));
  try {
    const file = path.join(work, 'replacement');
    fs.writeFileSync(file, bytes, { mode: fs.statSync(target).mode });
    fs.renameSync(file, target);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

function validateGrammarPins(manifest, modulesRoot) {
  if (manifest.dependencies['tree-sitter'] !== RUNTIME) {
    throw new Error(`Tree-sitter bundle is only validated for runtime ${RUNTIME}`);
  }
  // A grammar is recognised by its package basename, so a scoped package such as
  // @eagleoutice/tree-sitter-r is held to the same bundling and pinning rules.
  const grammars = Object.keys(manifest.dependencies).filter(
    (name) => name === 'tree-sitter' || name.split('/').pop().startsWith('tree-sitter-'),
  );
  for (const name of grammars) {
    if (
      !Array.isArray(manifest.bundleDependencies) ||
      !manifest.bundleDependencies.includes(name)
    ) {
      throw new Error(`${name} must be bundled; consumers do not inherit npm overrides`);
    }
    const installed = readJson(path.join(modulesRoot, name, 'package.json'));
    const identity = `${installed.name}@${installed.version}`;
    const pin = name === 'tree-sitter-typescript' ? `npm:${identity}` : installed.version;
    if (
      pin !== manifest.dependencies[name] ||
      (name === 'tree-sitter-typescript' && identity !== 'tree-sitter-typescript-next@0.25.7') ||
      (name === 'tree-sitter-javascript' && identity !== JAVASCRIPT)
    ) {
      throw new Error(`${name}: installed version differs from the exact package.json pin`);
    }
  }
}

function isPackageDirectory(entry, dir) {
  if (entry.isDirectory()) return true;
  return entry.isSymbolicLink() && fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory();
}

function collectBundlePackages(modulesRoot, repairs) {
  const repaired = [
    {
      dir: fs.realpathSync(path.join(modulesRoot, 'tree-sitter-javascript')),
      name: 'tree-sitter-javascript',
      identity: JAVASCRIPT,
    },
  ];
  const patches = [];
  const visited = new Set();
  function inspectPackage(dir) {
    const file = path.join(dir, 'package.json');
    if (!fs.existsSync(file)) return;
    const pkg = readJson(file);
    const identity = `${pkg.name}@${pkg.version}`;
    // Only the direct JavaScript dependency above gets the syntax correction.
    if (identity !== JAVASCRIPT && repairs.has(identity)) {
      repaired.push({ dir, name: pkg.name, identity });
    }
    const original = AUDITED_PEERS.get(identity);
    if (!original) return;
    // Also accept bundles prepared before peers were pinned exactly, so
    // an existing checkout can migrate through ordinary npm install.
    const accepted = [original, `${original} || ${RUNTIME}`, RUNTIME];
    if (!accepted.includes(pkg.peerDependencies?.['tree-sitter'])) {
      throw new Error(`Unexpected tree-sitter peer metadata for ${identity}`);
    }
    pkg.peerDependencies['tree-sitter'] = RUNTIME;
    patches.push({ file, pkg });
  }

  function visit(modules) {
    if (!fs.existsSync(modules)) return;
    modules = fs.realpathSync(modules);
    if (visited.has(modules)) return;
    visited.add(modules);
    for (const entry of fs.readdirSync(modules, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      const dir = path.join(modules, entry.name);
      if (!isPackageDirectory(entry, dir)) continue;
      if (entry.name.startsWith('@')) {
        visit(dir);
        continue;
      }
      const realDir = fs.realpathSync(dir);
      if (visited.has(realDir)) continue;
      visited.add(realDir);
      inspectPackage(realDir);
      visit(path.join(realDir, 'node_modules'));
      // pnpm links packages into node_modules but places their dependencies
      // beside the real package. Follow that container without traversing the
      // entire virtual store; realpaths deduplicate aliases and break cycles.
      let parent = path.dirname(realDir);
      if (path.basename(parent).startsWith('@')) parent = path.dirname(parent);
      if (path.basename(parent) === 'node_modules') visit(parent);
    }
  }
  visit(modulesRoot);
  const identities = new Set(patches.map(({ pkg }) => `${pkg.name}@${pkg.version}`));
  if (patches.length !== AUDITED_PEERS.size || identities.size !== AUDITED_PEERS.size) {
    throw new Error('Tree-sitter dependency layout changed; revalidate the audited peer manifests');
  }
  return { repaired, patches };
}

// node-gyp-build prefers local builds, even those for a publisher's other
// architecture. Preserve consumer source builds during ordinary postinstall.
function publicationShadows(dir) {
  const shadows = [];
  for (const mode of ['Release', 'Debug']) {
    const build = path.join(dir, 'build', mode);
    if (!fs.existsSync(build)) continue;
    for (const file of fs.readdirSync(build)) {
      if (file.endsWith('.node')) shadows.push(path.join(build, file));
    }
  }
  return shadows;
}

function prepareTreeSitterBundle(
  packageRoot = path.resolve(__dirname, '..'),
  { forPublication = false } = {},
) {
  const modulesRoot = path.join(packageRoot, 'node_modules');
  validateGrammarPins(readJson(path.join(packageRoot, 'package.json')), modulesRoot);
  const repairs = readRepairs(packageRoot);
  const { repaired, patches } = collectBundlePackages(modulesRoot, repairs);
  const binaries = [];
  for (const { dir, name, identity } of repaired) {
    for (const [tuple, bytes] of repairs.get(identity)) {
      const target = path.join(dir, 'prebuilds', tuple, `${name}.node`);
      // A changed upstream layout needs review rather than creating a second
      // candidate that node-gyp-build may not select.
      const candidates = fs
        .readdirSync(path.dirname(target))
        .filter((file) => file.endsWith('.node'));
      if (candidates.length !== 1 || candidates[0] !== path.basename(target)) {
        throw new Error(`Unexpected ${tuple} prebuild layout for ${identity}`);
      }
      binaries.push({ target, bytes });
    }
  }
  // TypeScript ships its own ARM64 binary now, but a local build can still
  // shadow the packaged prebuilds just as it did before the upgrade.
  const shadows = forPublication
    ? [path.join(modulesRoot, 'tree-sitter-typescript'), ...repaired.map(({ dir }) => dir)].flatMap(
        publicationShadows,
      )
    : [];

  // Validate the complete set before writing, so dependency drift cannot leave
  // a partially prepared bundle behind. Repeated pack operations are idempotent.
  for (const { file, pkg } of patches) {
    writePreparedFile(file, Buffer.from(JSON.stringify(pkg, null, 2) + '\n'));
  }
  for (const { target, bytes } of binaries) {
    writePreparedFile(target, bytes);
  }
  for (const file of shadows) fs.unlinkSync(file);
  return patches.map(({ pkg }) => `${pkg.name}@${pkg.version}`);
}

if (require.main === module) {
  const prepared = prepareTreeSitterBundle(undefined, {
    forPublication: process.argv.includes('--for-publication'),
  });
  console.log(
    `[tree-sitter-bundle] Validated runtime ${RUNTIME}; prepared ${prepared.length} peer manifests.`,
  );
}

module.exports = { prepareTreeSitterBundle };
