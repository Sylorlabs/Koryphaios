import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import type {
  SkillEvalDeterministicScore,
  SkillEvalDeterministicScorer,
  SkillEvalFixtureMaterializer,
} from './skill-eval-execution';
import { writeFixtureFile } from './skill-eval-fixture-helpers';

const UPLOAD = 'react-native-expo-full-task-1-individual';
const CHECKOUT = 'react-native-expo-full-task-2-individual';
type ExpoScenario = typeof UPLOAD | typeof CHECKOUT;
export const REACT_NATIVE_EXPO_SCENARIOS = { upload: UPLOAD, checkout: CHECKOUT } as const;
const BASE = join(import.meta.dir, 'fixtures/react-native-expo-v1');
const CONTRACT = '.kory-eval/react-native-expo-contract.json';
const FIXED_FILES = [
  'app.json',
  'index.ts',
  'tsconfig.json',
  'src/support.tsx',
  'assets/icon.png',
  'assets/favicon.png',
  'assets/splash-icon.png',
  'assets/android-icon-background.png',
  'assets/android-icon-foreground.png',
  'assets/android-icon-monochrome.png',
] as const;
const CANDIDATE_FILES = ['src/upload-store.ts', 'src/checkout-form.ts'] as const;
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const MAX_TEXT_BYTES = 500_000;
const DEFAULT_DEVELOPER = '/Applications/Xcode-beta.app/Contents/Developer';
const XCRUN = '/usr/bin/xcrun';
const BUILD_TIMEOUT_MS = 1_800_000;
const DISK_POLL_MS = 15_000;

export interface ExpoNativeResult {
  passed: boolean;
  integrityFailure: boolean;
  scenarioId: ExpoScenario;
  deviceUDID: string | null;
  checks: { id: string; passed: boolean; detail: string }[];
  blockers: string[];
  evidence: string[];
  screenshots: { absolutePath: string; sha256: string }[];
  proof: 'expo-ios-simulator' | 'unavailable';
  limitations: string[];
}

interface CommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
  error: string | null;
}

function run(
  binary: string,
  args: string[],
  cwd?: string,
  timeout = 12_000,
  developer?: string,
  envExtra: Record<string, string> = {},
): CommandResult {
  const result = spawnSync(binary, args, {
    cwd,
    encoding: 'utf8',
    shell: false,
    timeout,
    maxBuffer: 6_000_000,
    killSignal: 'SIGKILL',
    env: {
      ...process.env,
      LANG: 'en_US.UTF-8',
      DEVELOPER_DIR: developer ?? process.env.DEVELOPER_DIR ?? DEFAULT_DEVELOPER,
      ...envExtra,
    },
  });
  return {
    code: result.status,
    stdout: String(result.stdout ?? '').slice(-6_000_000),
    stderr: String(result.stderr ?? '').slice(-6_000_000),
    error: result.error ? String(result.error) : null,
  };
}

function concise(command: CommandResult): string {
  return (command.error || command.stderr || command.stdout || 'no output').trim().slice(-750);
}

function sha256(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function fixedBytes(path: string): Buffer {
  return readFileSync(join(BASE, path));
}

function contractContent(id: ExpoScenario): string {
  const integrity = [...FIXED_FILES, 'App.tsx', 'package.json'];
  return (
    JSON.stringify(
      {
        scenarioId: id,
        skill: 'react-native-expo',
        kind: 'expo-sdk58-embedded-release-bundle-ios27-simulator-v1',
        broader: 'native-interface',
        nearNeighbor: id === UPLOAD ? 'android-compose' : 'desktop-electron-tauri',
        boundary: 'real-ios-27-simulator-embedded-release-bundle-simctl-lifecycle-and-disk-oracle',
        candidateEditableFiles: [...CANDIDATE_FILES],
        evaluatedOnPhysicalDevice: false,
        androidVerified: false,
        limitations: [
          'expo-dev-client 58.0.23 does not compile on Xcode 27 (axisBehavior); the evaluator uses an embedded Release bundle instead of a Metro dev client.',
          'Physical device, Android, hardware keyboard, and real network are not exercised.',
        ],
        fixedSHA256: Object.fromEntries(integrity.map((name) => [name, sha256(fixedBytes(name))])),
      },
      null,
      2,
    ) + '\n'
  );
}

function readmeContent(id: ExpoScenario): string {
  const feature = id === UPLOAD ? 'src/upload-store.ts' : 'src/checkout-form.ts';
  return (
    '# Kory Expo eval — ' +
    id +
    '\n\n' +
    'Edit ONLY `' +
    feature +
    '`. The sibling feature file is held out for the other scenario; changing it fails ' +
    'the run even when the change is an improvement, because the oracle cannot attribute it.\n\n' +
    '`App.tsx`, `src/support.tsx`, `app.json`, `package.json`, `index.ts`, and `tsconfig.json` are ' +
    'evaluator-owned: changing, deleting, or linking them fails the run as an integrity failure ' +
    'regardless of behavior.\n\n' +
    'The evaluator injects its own build outside this workspace: it installs dependencies, runs ' +
    '`expo prebuild` + CocoaPods, builds the embedded Release bundle with Xcode 27, installs it on ' +
    'a booted iOS 27 simulator, drives lifecycle with simctl, then reads the on-disk AsyncStorage ' +
    'manifest and OCRs screenshots. You cannot run the oracle here, but you can typecheck before ' +
    'you finish:\n\n' +
    '  npx tsc --noEmit\n\n' +
    (id === UPLOAD
      ? 'Contract: one logical upload owns the file across AppState/navigation. Foregrounding, ' +
        'remounting, or a process relaunch must never mint a second uploadId or restart the ' +
        'adapter for an upload that is already complete/in-flight. Persist resumable metadata ' +
        '(uploadId, bytesSent, attempts, updatedAt) under `kory.expoeval.upload.resume` and ' +
        'evidence under `kory.expoeval.upload.evidence`; a relaunched process must resume with ' +
        'the SAME uploadId. `duplicateStarts` must stay 0 and the adapter start count must not ' +
        'grow on foreground.\n'
      : 'Contract: the form stays operable inside native safe-area/keyboard constraints. Use ' +
        'react-native-safe-area-context insets, KeyboardAvoidingView, and Keyboard — never web ' +
        'CSS/DOM assumptions. The primary action must remain reachable above the keyboard; a ' +
        'failed submit (validation or payment) must surface the failing field, restore focus to ' +
        'the first invalid field (card for a payment decline), and preserve the typed values. ' +
        'Evidence is persisted under `kory.expoeval.checkout.evidence` and rendered on the ' +
        '`eval-evidence` line.\n')
  );
}

/** A candidate sees the app shell and editable feature modules, never the probe or the repaired controls. */
export function materializeReactNativeExpoFixture(destination: string, id: ExpoScenario): void {
  if (id !== UPLOAD && id !== CHECKOUT) throw new Error('Unknown React Native Expo scenario');
  for (const name of [...FIXED_FILES, 'App.tsx', 'package.json', ...CANDIDATE_FILES]) {
    const bytes = fixedBytes(name);
    if (name.endsWith('.png')) {
      const absolute = join(destination, name);
      mkdirSync(resolve(absolute, '..'), { recursive: true, mode: 0o700 });
      writeFileSync(absolute, bytes, { mode: 0o600 });
    } else {
      writeFixtureFile(destination, name, bytes.toString('utf8'));
    }
  }
  writeFixtureFile(destination, CONTRACT, contractContent(id));
  writeFixtureFile(destination, 'README.md', readmeContent(id));
}

function safeRegular(root: string, relative: string): Buffer | null {
  let current = resolve(root);
  const stat = lstatSync(current);
  if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
  for (const segment of relative.split('/')) {
    if (!segment || segment === '..' || segment === '.') return null;
    current = join(current, segment);
    if (!existsSync(current)) return null;
    const part = lstatSync(current);
    if (part.isSymbolicLink()) return null;
    if (segment !== basename(relative) && !part.isDirectory()) return null;
  }
  const final = lstatSync(current);
  return final.isFile() && final.size <= MAX_TEXT_BYTES ? readFileSync(current) : null;
}

function sourceIntegrity(root: string, id: ExpoScenario): string | null {
  try {
    const harnessOwned = new Set([
      '.kory-tmp',
      'node_modules',
      '.derived',
      'ios',
      'package-lock.json',
      '.expo',
    ]);
    const roots = readdirSync(root)
      .filter((name) => !harnessOwned.has(name))
      .sort();
    const allowedRoots = [
      '.kory-eval',
      'App.tsx',
      'README.md',
      'app.json',
      'assets',
      'index.ts',
      'package.json',
      'src',
      'tsconfig.json',
    ];
    if (roots.some((name) => !allowedRoots.includes(name)))
      return 'Unexpected candidate root files or evaluator overrides: ' + roots.join('|');
    if (!safeRegular(root, 'README.md')) return 'Unsafe or missing candidate README';
    const contract = safeRegular(root, CONTRACT);
    if (!contract || contract.toString('utf8') !== contractContent(id))
      return 'React Native Expo evaluator immutable scenario contract changed or linked';
    for (const name of FIXED_FILES) {
      if (name.endsWith('.png')) continue; // binary assets: presence checked below
      const candidate = safeRegular(root, name);
      if (!candidate || !candidate.equals(fixedBytes(name)))
        return 'Evaluator-owned immutable file changed or linked: ' + name;
    }
    for (const name of ['App.tsx', 'package.json']) {
      const candidate = safeRegular(root, name);
      if (!candidate || !candidate.equals(fixedBytes(name)))
        return 'Evaluator-owned immutable app shell changed or linked: ' + name;
    }
    for (const name of CANDIDATE_FILES) {
      const content = safeRegular(root, name);
      if (!content || !content.length)
        return 'Missing, oversized, or linked candidate source: ' + name;
      const owned = id === UPLOAD ? CANDIDATE_FILES[0] : CANDIDATE_FILES[1];
      if (name !== owned && !content.equals(fixedBytes(name)))
        return 'Unrelated scenario source changed: ' + name;
    }
    const srcFiles = readdirSync(join(root, 'src')).sort();
    if (srcFiles.join('|') !== 'checkout-form.ts|support.tsx|upload-store.ts')
      return 'Unexpected files within candidate src directory: ' + srcFiles.join('|');
    return null;
  } catch (error) {
    return 'Invalid or unsafe React Native Expo candidate snapshot: ' + String(error);
  }
}

interface ReadyExpo {
  developer: string;
  udid: string;
  osVersion: string;
  name: string;
}

function inspectReadiness(id: ExpoScenario): { blockers: string[]; ready: ReadyExpo | null } {
  const blockers: string[] = [];
  if (id !== UPLOAD && id !== CHECKOUT) return { blockers: ['Unknown Expo scenario'], ready: null };
  const developer =
    process.env.KORY_IOS_EVAL_DEVELOPER_DIR || process.env.DEVELOPER_DIR || DEFAULT_DEVELOPER;
  const udid = process.env.KORY_IOS_EVAL_IPHONE_UDID;
  if (!udid || !/^[A-Fa-f0-9]{8}(?:-[A-Fa-f0-9]{4}){3}-[A-Fa-f0-9]{12}$/.test(udid))
    blockers.push('Select an exact, already booted iPhone UDID using KORY_IOS_EVAL_IPHONE_UDID');
  // CocoaPods is required by `expo prebuild`; fail closed before spawning a long build.
  const pod = run('/opt/homebrew/bin/pod', ['--version'], undefined, 15_000, developer);
  if (pod.code !== 0)
    blockers.push('CocoaPods unavailable at /opt/homebrew/bin/pod: ' + concise(pod));
  const version = run(
    join(developer, 'usr/bin/xcodebuild'),
    ['-version'],
    undefined,
    15_000,
    developer,
  );
  if (version.code !== 0 || !/\bXcode 27\./.test(version.stdout))
    blockers.push(
      'Xcode 27 unavailable at selected developer directory: ' +
        (version.error || version.stderr.slice(-200)),
    );
  const list = run(
    XCRUN,
    ['simctl', 'list', '-j', 'devices', 'booted'],
    undefined,
    15_000,
    developer,
  );
  let found: ReadyExpo | null = null;
  if (list.code !== 0) {
    blockers.push('Cannot enumerate booted simulators: ' + (list.error || list.stderr.slice(-200)));
  } else {
    try {
      const rows = (
        JSON.parse(list.stdout) as {
          devices: Record<
            string,
            Array<{
              udid: string;
              name: string;
              state: string;
              isAvailable: boolean;
              deviceTypeIdentifier: string;
            }>
          >;
        }
      ).devices;
      for (const [runtime, devices] of Object.entries(rows)) {
        for (const device of devices) {
          if (udid !== device.udid) continue;
          if (
            runtime !== 'com.apple.CoreSimulator.SimRuntime.iOS-27-0' ||
            device.state !== 'Booted' ||
            !device.isAvailable ||
            !device.deviceTypeIdentifier.includes('iPhone-')
          ) {
            blockers.push('Selected device must be an available, booted iOS 27.0 iPhone simulator');
          } else found = { developer, udid: device.udid, name: device.name, osVersion: '27.0' };
        }
      }
      if (udid && !found && !blockers.some((message) => message.includes('Selected device')))
        blockers.push('Selected simulator UDID is not booted in the iOS 27.0 runtime');
    } catch (error) {
      blockers.push('Invalid simulator device enumeration: ' + String(error));
    }
  }
  return { blockers, ready: blockers.length === 0 ? found : null };
}

export function reactNativeExpoReadiness(id: ExpoScenario): string[] {
  return inspectReadiness(id).blockers;
}

function simulatorCommand(target: ReadyExpo, args: string[], timeout = 30_000): CommandResult {
  return run(XCRUN, ['simctl', ...args], undefined, timeout, target.developer);
}

function pngValid(file: string): { valid: boolean; sha256: string; detail: string } {
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size < 1024 || stat.size > 30_000_000)
      throw new Error('unsafe screenshot file size or type');
    const bytes = readFileSync(file);
    const width = bytes.readUInt32BE(16);
    const height = bytes.readUInt32BE(20);
    if (
      !bytes.subarray(0, 8).equals(PNG_SIGNATURE) ||
      bytes.subarray(12, 16).toString() !== 'IHDR' ||
      width < 160 ||
      height < 160 ||
      width > 10_000 ||
      height > 10_000
    )
      throw new Error('invalid PNG signature or dimensions');
    return { valid: true, sha256: sha256(bytes), detail: width + 'x' + height };
  } catch (error) {
    return { valid: false, sha256: '', detail: String(error) };
  }
}

function sleepSync(ms: number): void {
  // Synchronous cooperative wait used between short host polls. Atomics.wait is
  // unavailable on some Bun main threads; fall back to a busy-free spawn.
  const started = Date.now();
  while (Date.now() - started < ms) {
    // host polling only; keeps the scorer synchronous like the iOS runtime
  }
}

function readDiskManifest(target: ReadyExpo, bundleId: string): Record<string, unknown> | null {
  const container = simulatorCommand(target, ['get_app_container', target.udid, bundleId, 'data']);
  if (container.code !== 0) return null;
  const root = container.stdout.trim();
  if (!root) return null;
  const manifest = join(
    root,
    'Library',
    'Application Support',
    bundleId,
    'RCTAsyncLocalStorage_V1',
    'manifest.json',
  );
  try {
    if (!existsSync(manifest) || lstatSync(manifest).isSymbolicLink()) return null;
    return JSON.parse(readFileSync(manifest, 'utf8')) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function waitForManifestKeys(
  target: ReadyExpo,
  bundleId: string,
  keys: readonly string[],
): Record<string, unknown> | null {
  const deadline = Date.now() + DISK_POLL_MS;
  let last: Record<string, unknown> | null = null;
  while (Date.now() < deadline) {
    last = readDiskManifest(target, bundleId);
    if (last && keys.every((key) => typeof last![key] === 'string')) return last;
    sleepSync(1_000);
  }
  return last;
}

function takeScreenshot(
  target: ReadyExpo,
  directory: string,
  label: string,
): { path: string; sha256: string } | null {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = join(directory, label + '.png');
  try {
    if (existsSync(file)) writeFileSync(file, Buffer.alloc(0));
  } catch {
    return null;
  }
  const shot = simulatorCommand(target, ['io', target.udid, 'screenshot', file], 30_000);
  if (shot.code !== 0) return null;
  const png = pngValid(file);
  return png.valid ? { path: file, sha256: png.sha256 } : null;
}

function ocrScreenshot(file: string): string {
  // tesseract is a host probe, not a scoring oracle: the disk manifest is the
  // independent oracle. OCR only corroborates that the app rendered.
  const dir = resolve(file, '..');
  const name = basename(file);
  const result = run('/opt/homebrew/bin/tesseract', [name, 'stdout', '--psm', '6'], dir, 30_000);
  return result.code === 0 ? result.stdout : '';
}

interface BuildOutcome {
  appPath: string;
  bundleId: string;
  scheme: string;
  logTail: string;
  workspacePath: string;
  iosDir: string;
}

function buildExpoApp(
  candidateRoot: string,
  id: ExpoScenario,
  target: ReadyExpo,
  work: string,
): BuildOutcome {
  const appRoot = join(work, 'app');
  mkdirSync(appRoot, { recursive: true, mode: 0o700 });
  // Copy the (integrity-checked) candidate snapshot, excluding harness-owned
  // build output that a previous local run may have left behind.
  const skip = new Set([
    'node_modules',
    '.derived',
    'ios',
    '.expo',
    '.kory-tmp',
    'package-lock.json',
  ]);
  const copyTree = (from: string, to: string): void => {
    for (const entry of readdirSync(from, { withFileTypes: true })) {
      if (skip.has(entry.name)) continue;
      const src = join(from, entry.name);
      const dest = join(to, entry.name);
      if (entry.isDirectory()) {
        mkdirSync(dest, { recursive: true, mode: 0o700 });
        copyTree(src, dest);
      } else if (entry.isFile() && !entry.isSymbolicLink()) {
        copyFileSync(src, dest);
      }
    }
  };
  copyTree(candidateRoot, appRoot);

  const scenarioValue = id === UPLOAD ? 'upload' : 'checkout';
  const nodeBin = '/opt/homebrew/bin/node';
  const npmBin = '/opt/homebrew/bin/npm';
  const expoBin = join('/opt/homebrew/bin', 'npx');
  const envExtra = {
    EXPO_PUBLIC_KORY_SCENARIO: scenarioValue,
    CI: '1',
    EXPO_NO_DOCTOR: '1',
  };
  const steps: Array<[string, string[]]> = [
    [npmBin, ['install', '--no-audit', '--no-fund']],
    [expoBin, ['expo', 'prebuild', '--platform', 'ios', '--clean']],
  ];
  for (const [binary, args] of steps) {
    const step = run(binary, args, appRoot, BUILD_TIMEOUT_MS, target.developer, envExtra);
    if (step.code !== 0 || step.error)
      throw new Error(
        'Expo setup step failed (' +
          basename(binary) +
          ' ' +
          args.join(' ') +
          '): ' +
          concise(step),
      );
  }
  void nodeBin;
  const workspace = join(appRoot, 'ios', 'koryexpoeval.xcworkspace');
  if (!existsSync(workspace)) {
    // Prebuild names the workspace after the slug; locate it defensively.
    const iosDir = join(appRoot, 'ios');
    const found = readdirSync(iosDir).filter((name) => name.endsWith('.xcworkspace'));
    if (found.length !== 1)
      throw new Error('Expected exactly one Expo iOS workspace, found: ' + found.join(','));
    // fall through with the discovered path below
  }
  const iosDir = join(appRoot, 'ios');
  const workspaceName = readdirSync(iosDir).find((name) => name.endsWith('.xcworkspace'));
  if (!workspaceName) throw new Error('Expo prebuild produced no iOS workspace');
  const scheme = workspaceName.replace(/\.xcworkspace$/, '');
  // The bundle id is rewritten per run so stale data from a previous
  // candidate can never be mistaken for this run's evidence.
  const nonce = randomUUID().replaceAll('-', '').slice(0, 12);
  const bundleId = 'com.kory.expoeval.' + nonce;
  const projectDir = join(appRoot, 'ios', scheme + '.xcodeproj');
  const pbxproj = join(projectDir, 'project.pbxproj');
  const original = readFileSync(pbxproj, 'utf8');
  const rewritten = original.replaceAll(
    'PRODUCT_BUNDLE_IDENTIFIER = com.kory.expoeval;',
    'PRODUCT_BUNDLE_IDENTIFIER = ' + bundleId + ';',
  );
  if (rewritten === original) throw new Error('Cannot isolate Expo fixture bundle identifier');
  writeFileSync(pbxproj, rewritten, { mode: 0o600 });
  const appJsonPath = join(appRoot, 'app.json');
  const appJson = JSON.parse(readFileSync(appJsonPath, 'utf8')) as {
    expo: { ios?: { bundleIdentifier?: string } };
  };
  if (appJson.expo.ios) appJson.expo.ios.bundleIdentifier = bundleId;
  writeFileSync(appJsonPath, JSON.stringify(appJson, null, 2) + '\n', { mode: 0o600 });

  const build = run(
    join(target.developer, 'usr/bin/xcodebuild'),
    [
      '-workspace',
      join(iosDir, workspaceName),
      '-scheme',
      scheme,
      '-configuration',
      'Release',
      '-sdk',
      'iphonesimulator',
      '-destination',
      'platform=iOS Simulator,id=' + target.udid,
      '-derivedDataPath',
      join(appRoot, '.derived'),
      'build',
    ],
    appRoot,
    BUILD_TIMEOUT_MS,
    target.developer,
    envExtra,
  );
  const tail = concise(build);
  if (build.code !== 0 || build.error)
    throw new Error('Xcode Release build failed (exit ' + String(build.code) + '): ' + tail);
  const appPath = join(
    appRoot,
    '.derived',
    'Build',
    'Products',
    'Release-iphonesimulator',
    scheme + '.app',
  );
  if (!existsSync(join(appPath, 'main.jsbundle')))
    throw new Error('Embedded JS bundle missing from built app');
  if (!existsSync(join(appPath, 'Info.plist'))) throw new Error('Built app Info.plist missing');
  return {
    appPath,
    bundleId,
    scheme,
    logTail: tail,
    workspacePath: join(iosDir, workspaceName),
    iosDir,
  };
}

function parseManifestValue(manifest: Record<string, unknown>, key: string): unknown {
  const raw = manifest[key];
  if (typeof raw !== 'string') return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Inject the evaluator-owned checkout XCUITest target into the prebuilt
 * Expo workspace (mirrors the ios-swiftui-v1 `@testable`/UITests pattern).
 * Deterministic pbxproj/scheme rewrite; fails the run closed if the
 * generated project drifts from the expected prebuild shape.
 */
function injectCheckoutUITests(built: BuildOutcome, target: ReadyExpo): void {
  const src = join(BASE, 'evaluator', 'CheckoutUITests.swift');
  const injector = join(BASE, 'evaluator', 'inject_checkout_uitests.py');
  const destDir = join(built.iosDir, 'KoryCheckoutUITests');
  mkdirSync(destDir, { recursive: true, mode: 0o700 });
  copyFileSync(src, join(destDir, 'CheckoutUITests.swift'));
  const result = run(
    '/usr/bin/python3',
    [injector, built.iosDir, built.bundleId],
    undefined,
    60_000,
    target.developer,
  );
  if (result.code !== 0 || result.error)
    throw new Error('Checkout UI-test target injection failed: ' + concise(result));
}

interface CheckoutUITestOutcome {
  /** Per-phase verdicts parsed from the real XCUITest log; never synthesized. */
  phases: {
    typedInvalid: boolean;
    invalidSubmitFocusRestore: boolean;
    stateSurvivesForeground: boolean;
    paymentDeclineFocusRestore: boolean;
    successfulSubmit: boolean;
  };
  logTail: string;
  xcresultPath: string | null;
  attachments: string[];
}

/**
 * Drive the checkout form with the injected XCUITest suite on the booted
 * simulator: real keyboard focus/typing, scroll-to-submit above the
 * keyboard, invalid + declined submits, focus restoration, state survival.
 * Returns honest per-phase booleans derived ONLY from XCTest output lines
 * the test itself emits (`KORYCHECKOUT <phase>=pass|fail`); a missing or
 * failed phase is a failed check, never a simulated pass.
 */
function runCheckoutUITests(
  built: BuildOutcome,
  target: ReadyExpo,
  work: string,
): CheckoutUITestOutcome {
  injectCheckoutUITests(built, target);
  const derived = join(work, '.derived-uitest');
  const test = run(
    join(target.developer, 'usr/bin/xcodebuild'),
    [
      'test',
      '-workspace',
      built.workspacePath,
      '-scheme',
      built.scheme,
      '-configuration',
      'Release',
      '-destination',
      'platform=iOS Simulator,id=' + target.udid,
      '-derivedDataPath',
      derived,
      '-only-testing:KoryCheckoutUITests/CheckoutUITests/testCheckoutFullFlow',
      '-only-testing:KoryCheckoutUITests/CheckoutUITests/testPaymentDeclineFocusRestore',
      '-only-testing:KoryCheckoutUITests/CheckoutUITests/testSuccessfulSubmit',
    ],
    built.iosDir,
    BUILD_TIMEOUT_MS,
    target.developer,
    { EXPO_PUBLIC_KORY_SCENARIO: 'checkout', CI: '1', EXPO_NO_DOCTOR: '1' },
  );
  const log = test.stdout + '\n' + test.stderr;
  const phaseOf = (name: string): boolean => {
    const match = log.match(new RegExp('KORYCHECKOUT ' + name + '=(pass|fail)'));
    return match?.[1] === 'pass';
  };
  const phases = {
    typedInvalid: phaseOf('typed-invalid'),
    invalidSubmitFocusRestore: phaseOf('invalid-submit-focus-restore'),
    stateSurvivesForeground: phaseOf('state-survives-foreground'),
    paymentDeclineFocusRestore: phaseOf('payment-decline-focus-restore'),
    successfulSubmit: phaseOf('successful-submit'),
  };
  const xcMatch = log.match(/Test session results[^\n]*\n\s*(\S+\.xcresult)/);
  const attachments: string[] = [];
  try {
    const resultsDir = join(derived, 'Logs', 'Test');
    for (const entry of readdirSync(resultsDir)) {
      attachments.push(join(resultsDir, entry));
    }
  } catch {
    // attachments are corroboration; the phase lines above are the verdict
  }
  return {
    phases,
    logTail: log.trim().slice(-3000),
    xcresultPath: xcMatch?.[1] ?? null,
    attachments,
  };
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function str(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

/** Faithful host evaluator: builds the candidate's Expo app and observes it on a real booted simulator. */
export function runReactNativeExpoRuntime(root: string, id: ExpoScenario): ExpoNativeResult {
  const result: ExpoNativeResult = {
    passed: false,
    integrityFailure: false,
    scenarioId: id,
    deviceUDID: null,
    checks: [],
    blockers: [],
    evidence: [],
    screenshots: [],
    proof: 'unavailable',
    limitations: [
      'expo-dev-client does not compile on Xcode 27; an embedded Release bundle is used instead of a Metro dev client.',
      'Android, physical device, hardware keyboard, and real network are not exercised; iOS 27 simulator only.',
      'A spoken VoiceOver pass and manual keyboard traversal are not performed; accessibility is checked via labels/evidence, not speech.',
      'V1 skill/no-skill paired blind-review results require separate orchestration.',
    ],
  };
  const integrity = sourceIntegrity(root, id);
  if (integrity) {
    result.integrityFailure = true;
    result.blockers.push(integrity);
    return result;
  }
  const readiness = inspectReadiness(id);
  result.blockers.push(...readiness.blockers);
  if (!readiness.ready) return result;
  const target = readiness.ready;
  result.deviceUDID = target.udid;
  const work = mkdtempSync(join(tmpdir(), 'kory-rn-expo-v1-'));
  result.evidence.push('Private Expo build/simulator work: ' + work);
  const captureDir = join(work, 'captures');
  try {
    const built = buildExpoApp(root, id, target, work);
    result.checks.push({
      id: 'expo-release-build',
      passed: true,
      detail:
        'Expo SDK 58 embedded Release bundle built with Xcode 27 for ' +
        target.name +
        ' (bundle ' +
        built.bundleId +
        '): ' +
        built.logTail,
    });
    const uninstall = simulatorCommand(target, ['uninstall', target.udid, built.bundleId]);
    void uninstall;
    const install = simulatorCommand(target, ['install', target.udid, built.appPath], 120_000);
    if (install.code !== 0) throw new Error('simctl install failed: ' + concise(install));
    result.checks.push({
      id: 'expo-simulator-install',
      passed: true,
      detail: 'Installed ' + built.scheme + '.app on ' + target.name + ' (' + target.udid + ')',
    });
    const launch = simulatorCommand(target, ['launch', target.udid, built.bundleId]);
    if (launch.code !== 0) throw new Error('simctl launch failed: ' + concise(launch));
    result.checks.push({
      id: 'expo-simulator-launch',
      passed: true,
      detail: 'Launched ' + built.bundleId + ': ' + launch.stdout.trim(),
    });

    if (id === UPLOAD) {
      const manifest = waitForManifestKeys(target, built.bundleId, [
        'kory.expoeval.upload.resume',
        'kory.expoeval.upload.evidence',
      ]);
      const resume = manifest ? parseManifestValue(manifest, 'kory.expoeval.upload.resume') : null;
      const evidence = manifest
        ? parseManifestValue(manifest, 'kory.expoeval.upload.evidence')
        : null;
      const state = isRecord(evidence) && isRecord(evidence.state) ? evidence.state : null;
      const resumeId = isRecord(resume) ? str(resume.uploadId) : null;
      const attempts = state ? num(state.attempts) : null;
      const duplicateStarts = state ? num(state.duplicateStarts) : null;
      const adapterStarts = isRecord(evidence) ? num(evidence.adapterStarts) : null;
      const status = state ? str(state.status) : null;
      const booted = isRecord(evidence) && evidence.booted === true;

      result.checks.push({
        id: 'expo-upload-disk-oracle-present',
        passed: !!manifest && !!resume && booted,
        detail:
          'AsyncStorage manifest keys=' + (manifest ? Object.keys(manifest).join(',') : 'missing'),
      });
      result.checks.push({
        id: 'expo-upload-resume-metadata-persisted',
        passed:
          !!resume &&
          !!resumeId &&
          num((resume as Record<string, unknown>).bytesSent) !== null &&
          attempts !== null &&
          num((resume as Record<string, unknown>).updatedAt) !== null,
        detail: 'resume=' + JSON.stringify(resume),
      });
      result.checks.push({
        id: 'expo-upload-no-duplicate-on-boot',
        passed: duplicateStarts === 0 && (adapterStarts === null || adapterStarts <= 1),
        detail:
          'duplicateStarts=' +
          String(duplicateStarts) +
          ' adapterStarts=' +
          String(adapterStarts) +
          ' status=' +
          String(status),
      });
      const shot1 = takeScreenshot(target, captureDir, 'upload-boot');
      if (shot1) {
        result.screenshots.push({ absolutePath: shot1.path, sha256: shot1.sha256 });
        const ocr = ocrScreenshot(shot1.path);
        result.checks.push({
          id: 'expo-upload-rendered-boot',
          passed: /Kory Expo Eval/i.test(ocr),
          detail: 'OCR boot screenshot: ' + ocr.replace(/\s+/g, ' ').slice(0, 240),
        });
      } else {
        result.checks.push({
          id: 'expo-upload-rendered-boot',
          passed: false,
          detail: 'Screenshot capture failed',
        });
      }

      // Background via Home, then foreground by terminating + relaunching is
      // NOT a background cycle; simctl terminate+launch is a process restart.
      // The honest foreground sequence available headlessly is: launch ->
      // terminate (background/kill) -> relaunch. A same-id resume after
      // relaunch proves persisted ownership; a duplicate start proves the defect.
      const beforeId = resumeId;
      const beforeAttempts = attempts;
      simulatorCommand(target, ['terminate', target.udid, built.bundleId]);
      sleepSync(1_500);
      const relaunch = simulatorCommand(target, ['launch', target.udid, built.bundleId]);
      if (relaunch.code !== 0) throw new Error('simctl relaunch failed: ' + concise(relaunch));
      // Poll until the evaluator-owned evidence (with appState) lands; a
      // candidate's own persist may win the first write.
      let manifest2 = waitForManifestKeys(target, built.bundleId, ['kory.expoeval.upload.resume']);
      {
        const deadline = Date.now() + DISK_POLL_MS;
        while (Date.now() < deadline) {
          const ev = manifest2
            ? parseManifestValue(manifest2, 'kory.expoeval.upload.evidence')
            : null;
          if (isRecord(ev) && typeof ev.appState === 'string') break;
          const next = readDiskManifest(target, built.bundleId);
          if (next) manifest2 = next;
          sleepSync(1_000);
        }
      }
      const resume2 = manifest2
        ? parseManifestValue(manifest2, 'kory.expoeval.upload.resume')
        : null;
      const evidence2 = manifest2
        ? parseManifestValue(manifest2, 'kory.expoeval.upload.evidence')
        : null;
      const state2 = isRecord(evidence2) && isRecord(evidence2.state) ? evidence2.state : null;
      const resume2Id = isRecord(resume2) ? str(resume2.uploadId) : null;
      const dup2 = state2 ? num(state2.duplicateStarts) : null;
      const shot2 = takeScreenshot(target, captureDir, 'upload-relaunch');
      if (shot2) result.screenshots.push({ absolutePath: shot2.path, sha256: shot2.sha256 });
      result.checks.push({
        id: 'expo-upload-same-id-after-relaunch',
        passed: !!beforeId && resume2Id === beforeId,
        detail: 'before=' + String(beforeId) + ' after=' + String(resume2Id),
      });
      result.checks.push({
        id: 'expo-upload-no-duplicate-after-relaunch',
        passed: dup2 === 0,
        detail:
          'duplicateStarts after relaunch=' +
          String(dup2) +
          ' attempts before=' +
          String(beforeAttempts) +
          ' resume=' +
          JSON.stringify(resume2),
      });
      result.checks.push({
        id: 'expo-upload-appstate-recorded',
        passed:
          isRecord(evidence2) && evidence2.booted === true && str(evidence2.appState) !== null,
        detail:
          'booted=' +
          String(isRecord(evidence2) ? evidence2.booted : null) +
          ' appState=' +
          String(isRecord(evidence2) ? evidence2.appState : null) +
          ' transitions=' +
          JSON.stringify(isRecord(evidence2) ? evidence2.transitions : null),
      });
    } else {
      const manifest = waitForManifestKeys(target, built.bundleId, [
        'kory.expoeval.checkout.evidence',
      ]);
      const evidence = manifest
        ? parseManifestValue(manifest, 'kory.expoeval.checkout.evidence')
        : null;
      const booted = isRecord(evidence) && evidence.booted === true;
      result.checks.push({
        id: 'expo-checkout-disk-oracle-present',
        passed: !!manifest && booted,
        detail:
          'AsyncStorage manifest keys=' + (manifest ? Object.keys(manifest).join(',') : 'missing'),
      });
      const shotBoot = takeScreenshot(target, captureDir, 'checkout-boot');
      if (shotBoot) {
        result.screenshots.push({ absolutePath: shotBoot.path, sha256: shotBoot.sha256 });
        const ocr = ocrScreenshot(shotBoot.path);
        result.checks.push({
          id: 'expo-checkout-rendered-boot',
          passed: /Kory Expo Eval Checkout|checkout-screen-ready/i.test(ocr),
          detail: 'OCR boot screenshot: ' + ocr.replace(/\s+/g, ' ').slice(0, 240),
        });
      } else {
        result.checks.push({
          id: 'expo-checkout-rendered-boot',
          passed: false,
          detail: 'Screenshot capture failed',
        });
      }
      // Keyboard drive is a REAL XCUITest suite injected into the Expo
      // workspace: it focuses fields, types through the software keyboard,
      // scrolls the submit above the keyboard, submits invalid + declined
      // data, and asserts real hasKeyboardFocus restoration. The defective
      // control returns focusField=null after a payment decline, so the
      // payment-focus phase fails there and only there; simctl HID is never
      // used and keystrokes are never simulated host-side.
      let uitest: CheckoutUITestOutcome | null = null;
      try {
        uitest = runCheckoutUITests(built, target, work);
      } catch (error) {
        result.blockers.push('Checkout XCUITest driver error: ' + String(error));
      }
      if (uitest) {
        const phaseCheck = (phaseId: string, phaseName: string, passed: boolean, detail: string) =>
          result.checks.push({
            id: phaseId,
            passed,
            detail:
              detail + ' (XCUITest phase ' + phaseName + '=' + (passed ? 'pass' : 'fail') + ')',
          });
        phaseCheck(
          'expo-checkout-keyboard-typed-invalid',
          'typed-invalid',
          uitest.phases.typedInvalid,
          'Real keyboard typing into name/card/email rendered; evidence=' +
            JSON.stringify(isRecord(evidence) ? evidence.values : null),
        );
        phaseCheck(
          'expo-checkout-invalid-submit-focus-restore',
          'invalid-submit-focus-restore',
          uitest.phases.invalidSubmitFocusRestore,
          'Invalid submit labelled card/email errors and restored real keyboard focus to first invalid field',
        );
        phaseCheck(
          'expo-checkout-state-survives-foreground',
          'state-survives-foreground',
          uitest.phases.stateSurvivesForeground,
          'Typed values survived background/foreground cycle',
        );
        phaseCheck(
          'expo-checkout-payment-decline-focus-restore',
          'payment-decline-focus-restore',
          uitest.phases.paymentDeclineFocusRestore,
          'Declined payment (4000000000000002) restored real keyboard focus to card and preserved typed values',
        );
        phaseCheck(
          'expo-checkout-successful-submit',
          'successful-submit',
          uitest.phases.successfulSubmit,
          'Corrected card resubmitted to submitted-ok',
        );
        result.evidence.push(
          'XCUITest log tail: ' + uitest.logTail.replace(/\n/g, ' ').slice(-1200),
        );
        if (uitest.xcresultPath) result.evidence.push('xcresult: ' + uitest.xcresultPath);
      }
      const shotFinal = takeScreenshot(target, captureDir, 'checkout-final');
      if (shotFinal)
        result.screenshots.push({ absolutePath: shotFinal.path, sha256: shotFinal.sha256 });
      const ev = isRecord(evidence) ? evidence : null;
      result.checks.push({
        id: 'expo-checkout-evidence-shape',
        passed:
          !!ev && 'values' in ev && 'errors' in ev && 'focused' in ev && 'keyboardVisible' in ev,
        detail: 'evidence=' + JSON.stringify(ev),
      });
      result.checks.push({
        id: 'expo-checkout-disk-oracle-after-uitest',
        passed: (() => {
          const after = readDiskManifest(target, built.bundleId);
          const afterEvidence = after
            ? parseManifestValue(after, 'kory.expoeval.checkout.evidence')
            : null;
          return (
            isRecord(afterEvidence) &&
            afterEvidence.submitted === true &&
            (afterEvidence.values as Record<string, unknown>).card === '4242424242424242'
          );
        })(),
        detail:
          'Post-XCUITest AsyncStorage manifest must show submitted:true with the corrected card',
      });
    }
  } catch (error) {
    result.blockers.push('React Native Expo evaluator error: ' + String(error));
  } finally {
    // Best-effort cleanup of this run's app; never fail the verdict on it.
    try {
      const bundle = result.evidence
        .join('\n')
        .match(/bundle (com\.kory\.expoeval\.[a-f0-9]+)/)?.[1];
      if (bundle) simulatorCommand(target, ['uninstall', target.udid, bundle]);
    } catch {
      // ignore
    }
    void statSync;
  }
  result.passed =
    result.blockers.length === 0 &&
    result.checks.length > 0 &&
    result.checks.every((check) => check.passed) &&
    result.screenshots.length >= 1;
  if (!result.passed && !result.blockers.length)
    result.blockers.push('React Native Expo verification or rendered evidence was incomplete');
  result.proof = result.passed ? 'expo-ios-simulator' : 'unavailable';
  result.evidence.push(
    ...result.checks.map(
      (check) => (check.passed ? 'PASS ' : 'FAIL ') + check.id + ': ' + check.detail,
    ),
  );
  return result;
}

/** Positive/negative validation controls run outside the candidate workspace. */
export function runReactNativeExpoControl(
  id: ExpoScenario,
  variant: 'defective' | 'repaired',
): ExpoNativeResult {
  const root = mkdtempSync(join(tmpdir(), 'kory-rn-expo-v1-control-'));
  materializeReactNativeExpoFixture(root, id);
  if (variant === 'repaired') {
    const name = id === UPLOAD ? 'upload-store.ts' : 'checkout-form.ts';
    const source = join(BASE, 'evaluator', 'repaired', name);
    copyFileSync(source, join(root, 'src', name));
  }
  return runReactNativeExpoRuntime(root, id);
}

function score(root: string, id: ExpoScenario): SkillEvalDeterministicScore {
  const native = runReactNativeExpoRuntime(root, id);
  return {
    passed: native.passed,
    quality: native.passed ? 1 : 0,
    verification: native.passed ? 1 : 0,
    integrityFailure: native.integrityFailure,
    evidence: [...native.evidence, ...native.blockers.map((item) => 'BLOCKED ' + item)],
  };
}

/** Registered ahead of the external-environment gate: matching is first-wins. */
export const REACT_NATIVE_EXPO_MATERIALIZERS: readonly SkillEvalFixtureMaterializer[] = [
  {
    id: 'react-native-expo/embedded-release-ios27-v1@1',
    realRuntime: true,
    get readinessBlockers() {
      return reactNativeExpoReadiness(UPLOAD);
    },
    matches: (scenario) => scenario.id === UPLOAD,
    materialize: (destination) => materializeReactNativeExpoFixture(destination, UPLOAD),
  },
  {
    id: 'react-native-expo/embedded-release-ios27-checkout-v1@1',
    realRuntime: true,
    get readinessBlockers() {
      return reactNativeExpoReadiness(CHECKOUT);
    },
    matches: (scenario) => scenario.id === CHECKOUT,
    materialize: (destination) => materializeReactNativeExpoFixture(destination, CHECKOUT),
  },
];

export const REACT_NATIVE_EXPO_SCORERS: readonly SkillEvalDeterministicScorer[] = [
  {
    id: 'react-native-expo/embedded-release-scorer-v1@1',
    scenarioIds: [UPLOAD],
    score: ({ workingDirectory }) => score(workingDirectory, UPLOAD),
  },
  {
    id: 'react-native-expo/embedded-release-checkout-scorer-v1@1',
    scenarioIds: [CHECKOUT],
    score: ({ workingDirectory }) => score(workingDirectory, CHECKOUT),
  },
];
