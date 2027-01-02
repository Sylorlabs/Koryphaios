export type Size = { width: number; height: number };
export type ResizeCapability =
  | { supported: false; reason: string }
  | { supported: true; sessionId: string; min: Size; max: Size; unit: 'logical-point' };

export type FitPlan =
  | { kind: 'preview'; reason: string }
  | { kind: 'resize'; sessionId: string; size: Size }
  | { kind: 'actual' };

/** Fit uses the available panel's aspect, never independent X/Y stretching.
 * The selected host supplies bounds+session identity only after explicit consent.
 * If the physical window cannot accommodate the aspect ratio, keep preview fit.
 */
export function planPhysicalFit(
  mode: 'fit' | 'actual',
  panel: Size,
  capability: ResizeCapability,
): FitPlan {
  if (mode === 'actual') return { kind: 'actual' };
  if (!capability.supported) return { kind: 'preview', reason: capability.reason };
  const dimensions = [
    panel.width,
    panel.height,
    capability.min.width,
    capability.min.height,
    capability.max.width,
    capability.max.height,
  ];
  if (!capability.sessionId || dimensions.some((n) => !Number.isFinite(n) || n <= 0)) {
    return { kind: 'preview', reason: 'Invalid window geometry.' };
  }
  const lower = Math.max(capability.min.width / panel.width, capability.min.height / panel.height);
  const upper = Math.min(capability.max.width / panel.width, capability.max.height / panel.height);
  if (lower > upper) return { kind: 'preview', reason: 'Window cannot fit this panel aspect.' };
  const scale = Math.max(lower, Math.min(1, upper));
  const width = Math.round(panel.width * scale);
  const height = Math.round(panel.height * scale);
  if (
    width < capability.min.width ||
    height < capability.min.height ||
    width > capability.max.width ||
    height > capability.max.height
  )
    return { kind: 'preview', reason: 'Window cannot fit this panel aspect.' };
  return { kind: 'resize', sessionId: capability.sessionId, size: { width, height } };
}

/** Resize acknowledgement is valid only for current user selection and target session.
 * Never forward coordinates based on an older frame layout.
 */
export function canResumeInput(
  selectedSession: string,
  resizeAck: { sessionId: string; revision: number; size: Size },
  currentRevision: number,
  frame: { sessionId: string; revision: number; size: Size },
): boolean {
  return Boolean(
    selectedSession &&
    resizeAck.sessionId === selectedSession &&
    frame.sessionId === selectedSession &&
    resizeAck.revision === currentRevision &&
    frame.revision === currentRevision &&
    frame.size.width === resizeAck.size.width &&
    frame.size.height === resizeAck.size.height,
  );
}
