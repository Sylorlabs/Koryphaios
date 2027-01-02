// Import-boundary guards (AGENTS.md mechanical invariants, architecture #1/#5).
//
// Two rules that ESLint cannot fully express are enforced here:
//   1. Only routes/, server.ts and bootstrap.ts may import the route layer —
//      checked for static imports, re-exports and dynamic import() calls.
//   2. The backend module cycle cannot grow back: the largest strongly
//      connected component of backend/src (non-test) modules may not exceed
//      the baseline measured when the boundary was introduced. Removing a
//      cycle lowers the number and tightens the guard.

import ts from 'typescript';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { describe, expect, test } from 'bun:test';

const ROOT = resolve(import.meta.dir, '..');
const BACKEND_SRC = join(ROOT, 'backend/src');
const SHARED_SRC = join(ROOT, 'shared/src');
const FRONTEND_SRC = join(ROOT, 'frontend/src');

/** Largest cyclic SCC of backend/src non-test modules at the time the guard
 *  was added (tools/providers/kory/billing/stores — the orchestrator cycle). */
const MAX_CYCLIC_SCC_FILES = 171;

function walkTypeScript(dir: string, acc: string[] = []): string[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return acc;
  }
  for (const entry of entries) {
    if (entry === 'node_modules' || entry === 'build' || entry === 'dist') continue;
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      walkTypeScript(full, acc);
      continue;
    }
    if (entry.endsWith('.ts') && !entry.endsWith('.d.ts')) acc.push(full);
  }
  return acc;
}

function isTestFile(path: string): boolean {
  return path.endsWith('.test.ts') || path.includes(`${sep}__tests__${sep}`);
}

function moduleSpecifiers(source: string, fileName: string): string[] {
  const parsed = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const specifiers: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      specifiers.push(node.moduleSpecifier.text);
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length > 0 &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      specifiers.push(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  };
  visit(parsed);
  return specifiers;
}

function resolveImport(fromFile: string, specifier: string): string | null {
  if (specifier === '@koryphaios/shared' || specifier.startsWith('@koryphaios/shared/')) {
    const tail = specifier.slice('@koryphaios/shared'.length).replace(/^\//, '');
    return resolveModulePath(join(SHARED_SRC, tail));
  }
  if (!specifier.startsWith('.')) return null;
  return resolveModulePath(resolve(dirname(fromFile), specifier));
}

function resolveModulePath(candidate: string): string | null {
  const candidates = [candidate];
  if (candidate.endsWith('.js')) candidates.push(`${candidate.slice(0, -3)}.ts`);
  candidates.push(`${candidate}.ts`, join(candidate, 'index.ts'));
  for (const path of candidates) {
    try {
      if (statSync(path).isFile()) return path;
    } catch {
      // Try the next candidate.
    }
  }
  return null;
}

interface ImportGraph {
  nodes: Map<string, string[]>;
  edges: Array<{ from: string; to: string }>;
}

function buildGraph(root: string): ImportGraph {
  const nodes = new Map<string, string[]>();
  const edges: Array<{ from: string; to: string }> = [];
  for (const file of walkTypeScript(root)) {
    if (isTestFile(file)) continue;
    const targets: string[] = [];
    for (const specifier of moduleSpecifiers(readFileSync(file, 'utf8'), file)) {
      const target = resolveImport(file, specifier);
      if (!target) continue;
      if (!isAbsolute(target) || (!target.startsWith(root) && !target.startsWith(SHARED_SRC))) {
        continue;
      }
      targets.push(target);
      edges.push({ from: file, to: target });
    }
    nodes.set(file, targets);
  }
  return { nodes, edges };
}

/** Tarjan's strongly connected components, largest first. */
function largestCycle(graph: ImportGraph): string[][] {
  let nextIndex = 0;
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const components: string[][] = [];
  const strongConnect = (node: string): void => {
    index.set(node, nextIndex);
    low.set(node, nextIndex);
    nextIndex += 1;
    stack.push(node);
    onStack.add(node);
    for (const target of graph.nodes.get(node) ?? []) {
      if (!graph.nodes.has(target)) continue;
      if (!index.has(target)) {
        strongConnect(target);
        low.set(node, Math.min(low.get(node)!, low.get(target)!));
      } else if (onStack.has(target)) {
        low.set(node, Math.min(low.get(node)!, index.get(target)!));
      }
    }
    if (low.get(node) === index.get(node)) {
      const component: string[] = [];
      for (;;) {
        const member = stack.pop()!;
        onStack.delete(member);
        component.push(member);
        if (member === node) break;
      }
      if (component.length > 1) components.push(component);
    }
  };
  for (const node of graph.nodes.keys()) {
    if (!index.has(node)) strongConnect(node);
  }
  return components.sort((left, right) => right.length - left.length);
}

describe('backend import boundaries', () => {
  const graph = buildGraph(BACKEND_SRC);

  test('only the composition roots and routes import the route layer', () => {
    const allowedImporters = new Set([
      join(BACKEND_SRC, 'server.ts'),
      join(BACKEND_SRC, 'bootstrap.ts'),
    ]);
    const violations: string[] = [];
    for (const edge of graph.edges) {
      const fromRel = relative(BACKEND_SRC, edge.from);
      const toRel = relative(BACKEND_SRC, edge.to);
      if (!toRel.startsWith(`routes${sep}`)) continue;
      if (fromRel.startsWith(`routes${sep}`) || allowedImporters.has(edge.from)) continue;
      violations.push(`${fromRel} -> ${toRel}`);
    }
    expect(violations).toEqual([]);
  });

  test('shared and backend never import the frontend source tree', () => {
    const offenders: string[] = [];
    for (const root of [BACKEND_SRC, SHARED_SRC]) {
      for (const file of walkTypeScript(root)) {
        if (isTestFile(file)) continue;
        const source = readFileSync(file, 'utf8');
        for (const specifier of moduleSpecifiers(source, file)) {
          const target = resolveImport(file, specifier);
          if (target && target.startsWith(FRONTEND_SRC)) {
            offenders.push(`${relative(ROOT, file)} -> ${relative(ROOT, target)}`);
          }
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  test('svelte components do not sniff the OS outside utils/platform.ts', () => {
    // ESLint has no Svelte parser in this config, so .svelte files need their
    // own mechanical check for AGENTS.md's platform-separation rule.
    const sniff = /navigator\s*\.\s*(platform|userAgent|userAgentData)\b/;
    const offenders: string[] = [];
    const walkSvelte = (dir: string): void => {
      let entries: string[];
      try {
        entries = readdirSync(dir);
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry === 'node_modules' || entry === 'build' || entry === '.svelte-kit') continue;
        const full = join(dir, entry);
        const stat = statSync(full);
        if (stat.isDirectory()) {
          walkSvelte(full);
          continue;
        }
        if (!entry.endsWith('.svelte')) continue;
        if (sniff.test(readFileSync(full, 'utf8'))) offenders.push(relative(ROOT, full));
      }
    };
    walkSvelte(FRONTEND_SRC);
    expect(offenders).toEqual([]);
  });

  test('the backend module cycle does not grow past its recorded baseline', () => {
    const components = largestCycle(graph);
    const largest = components[0]?.length ?? 0;
    if (largest > MAX_CYCLIC_SCC_FILES) {
      const sample = components[0]!.slice(0, 25).map((file) => relative(BACKEND_SRC, file));
      throw new Error(
        `Backend import cycle grew to ${largest} files (baseline ${MAX_CYCLIC_SCC_FILES}); ` +
          `move shared code into services/ or runtime/ instead of importing across layers. Sample: ${sample.join(', ')}`,
      );
    }
    expect(largest).toBeLessThanOrEqual(MAX_CYCLIC_SCC_FILES);
  });
});
