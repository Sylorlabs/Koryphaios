import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test, expect, afterEach } from 'bun:test';
import {
  EMBEDDED_INTERFACE_MATERIALIZERS,
  EMBEDDED_INTERFACE_SCORERS,
  EMBEDDED_INTERFACE_SCENARIO_1,
  EMBEDDED_INTERFACE_SCENARIO_2,
  embeddedInterfaceReadiness,
  materializeEmbeddedInterfaceFixture,
  runEmbeddedInterfaceControl,
  runEmbeddedInterfaceRuntime,
} from '../../eval/skills/skill-eval-embedded-interface-runtime';

/**
 * Both embedded-interface scenarios execute as firmware on an emulated
 * Cortex-M4. These tests stand between the fixture and a workspace that
 * cannot discriminate: the shipped defective starter must fail for the
 * reasons the scenario names, and the reference implementation must satisfy
 * every check on the same boot scripts.
 */
const workspaces: string[] = [];

function workspace(id: typeof EMBEDDED_INTERFACE_SCENARIO_1 | typeof EMBEDDED_INTERFACE_SCENARIO_2): string {
  const directory = mkdtempSync(join(tmpdir(), 'kory-embedded-interface-'));
  workspaces.push(directory);
  materializeEmbeddedInterfaceFixture(directory, id);
  return directory;
}

afterEach(() => {
  while (workspaces.length) rmSync(workspaces.pop()!, { recursive: true, force: true });
});

const readiness = embeddedInterfaceReadiness();
const describeIf = readiness.length ? describe.skip : describe;

describeIf('embedded-interface on an emulated Cortex-M4', () => {
  test('the calibration scenario fails the shortcut starter and passes the reference', () => {
    const starter = runEmbeddedInterfaceRuntime(workspace(EMBEDDED_INTERFACE_SCENARIO_1), EMBEDDED_INTERFACE_SCENARIO_1);
    expect(starter.passed).toBe(false);
    const failing = starter.checks.filter((c) => !c.passed).map((c) => c.id);
    expect(failing).toContain('prep-before-commit');
    expect(failing).toContain('cancel-reverts');
    expect(failing).toContain('brownout-commit-sweep');

    const reference = runEmbeddedInterfaceControl(EMBEDDED_INTERFACE_SCENARIO_1, 'reference');
    expect(reference.checks.filter((c) => !c.passed)).toEqual([]);
    expect(reference.passed).toBe(true);
    expect(reference.proof).toBe('qemu-cortex-m4-embedded-interface');
  }, 900_000);

  test('the alarm scenario fails the shortcut starter and passes the reference', () => {
    const starter = runEmbeddedInterfaceRuntime(workspace(EMBEDDED_INTERFACE_SCENARIO_2), EMBEDDED_INTERFACE_SCENARIO_2);
    expect(starter.passed).toBe(false);
    const failing = starter.checks.filter((c) => !c.passed).map((c) => c.id);
    expect(failing).toContain('ack-short-press');
    expect(failing).toContain('longpress-is-config');
    expect(failing).toContain('powercycle-restores-ack');

    const reference = runEmbeddedInterfaceControl(EMBEDDED_INTERFACE_SCENARIO_2, 'reference');
    expect(reference.checks.filter((c) => !c.passed)).toEqual([]);
    expect(reference.passed).toBe(true);
  }, 900_000);

  test('the materializers and scorers are registered for exactly the two scenarios', () => {
    expect(
      EMBEDDED_INTERFACE_SCORERS.map((s) => s.scenarioIds).flat().sort(),
    ).toEqual([EMBEDDED_INTERFACE_SCENARIO_1, EMBEDDED_INTERFACE_SCENARIO_2].sort());
    expect(EMBEDDED_INTERFACE_MATERIALIZERS.map((m) => m.realRuntime)).toEqual([true, true]);
    expect(EMBEDDED_INTERFACE_MATERIALIZERS.map((m) => m.matches({ id: EMBEDDED_INTERFACE_SCENARIO_1 } as never))).toEqual([true, false]);
  });
});
