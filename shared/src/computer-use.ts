/** Computer-use permissions are separate from generic tool approval and OS consent. */
export const COMPUTER_CAPABILITIES = [
  'discover',
  'observe',
  'interact',
  'manageWindows',
  'clipboardRead',
  'clipboardWrite',
  'transfer',
  'sensitive',
] as const;
export type ComputerCapability = (typeof COMPUTER_CAPABILITIES)[number];
export type ComputerPermission = 'allow' | 'ask' | 'block';
export type ComputerRolePermission = ComputerPermission | 'inherit';
export const IMPLEMENTED_COMPUTER_CAPABILITIES = [
  'discover',
  'observe',
  'interact',
  'manageWindows',
] as const;
export const isImplementedComputerCapability = (c: ComputerCapability) =>
  (IMPLEMENTED_COMPUTER_CAPABILITIES as readonly ComputerCapability[]).includes(c);
export const COMPUTER_ROLES = ['manager', 'worker', 'critic'] as const;
export type ComputerRole = (typeof COMPUTER_ROLES)[number];
export const COMPUTER_TIERS = ['ask', 'edits', 'guarded', 'yolo', 'custom'] as const;
export type ComputerTier = (typeof COMPUTER_TIERS)[number];
export interface ComputerAppPermission {
  appId: string;
  label: string;
  capabilities: Partial<Record<ComputerCapability, ComputerPermission>>;
}
export interface ComputerUseSettings {
  enabled: boolean;
  /** Distinguishes newly contextual role defaults from saved legacy global rules. */
  roleDefaultsVersion: 2;
  /** Permission presets and orchestration roles are independent gates. */
  byTier: Record<ComputerTier, Record<ComputerCapability, ComputerPermission>>;
  byRole: Record<ComputerRole, Record<ComputerCapability, ComputerRolePermission>>;
  apps: ComputerAppPermission[];
}
/** Fresh role defaults are contextual; an explicit saved override applies in every preset. */
export function defaultComputerRolePermission(
  tier: ComputerTier,
  role: ComputerRole,
  capability: ComputerCapability,
): ComputerPermission {
  if (!isImplementedComputerCapability(capability)) return 'block';
  if (tier === 'yolo') return 'allow';
  if (role === 'critic' && capability !== 'discover' && capability !== 'observe') return 'block';
  return 'ask';
}

export function defaultComputerUseSettings(): ComputerUseSettings {
  const all = <T extends ComputerRolePermission>(permission: T) =>
    Object.fromEntries(COMPUTER_CAPABILITIES.map((c) => [c, permission])) as Record<
      ComputerCapability,
      T
    >;
  const supported = (permission: ComputerPermission) => ({
    ...all('block'),
    discover: permission,
    observe: permission,
    interact: permission,
    manageWindows: permission,
  });
  return {
    enabled: true,
    roleDefaultsVersion: 2,
    byTier: {
      ask: { ...supported('ask'), manageWindows: 'block' },
      edits: { ...supported('ask'), manageWindows: 'block' },
      guarded: supported('ask'),
      yolo: supported('allow'),
      custom: supported('ask'),
    },
    byRole: { manager: all('inherit'), worker: all('inherit'), critic: all('inherit') },
    apps: [],
  };
}

/** The user explicitly selects one discovered identity. No integration/OS consent is implied. */
export function suggestedComputerAppGrant(
  settings: ComputerUseSettings,
  tier: ComputerTier,
): Partial<Record<ComputerCapability, ComputerPermission>> {
  return Object.fromEntries(
    COMPUTER_CAPABILITIES.filter((c) => c !== 'discover').map((c) => [
      c,
      isImplementedComputerCapability(c) ? settings.byTier[tier][c] : 'block',
    ]),
  );
}
export interface ComputerTarget {
  /** OS-resolved identity; never trust an agent-supplied display label. */
  appId: string;
  windowId: string;
  title: string;
  pid: number;
  scope?: 'window' | 'desktop' | 'browser-tab';
  /** Keep the window out of the person's way; capture still reads its pixels. */
  hidden?: boolean;
}
export const WORKSPACE_BROWSER_APP_ID = 'koryphaios.workspace-browser';
export const PERSONAL_BROWSER_APP_ID = 'koryphaios.personal-browser';

/** A document-scoped operation. The desktop pointer, clipboard and focus are never involved. */
export type BrowserTabAction = Extract<
  ComputerAction,
  { kind: 'listElements' | 'observe' | 'click' | 'doubleClick' | 'type' | 'key' | 'scroll' }
>;
export interface ComputerElement {
  /** Short-lived identifier returned by element discovery for this window. */
  elementId: string;
  role: string;
  name?: string;
  value?: string;
  description?: string;
  x: number;
  y: number;
  width: number;
  height: number;
  enabled: boolean;
  actions: string[];
}
export interface ComputerPlatformStatus {
  platform: string;
  available: boolean;
  capabilities: ComputerCapability[];
  limitations: string[];
  /** Exact operations available; broad capabilities alone do not imply action support. */
  actions?: string[];
}
export type ComputerAction =
  | { kind: 'discover' }
  | { kind: 'listElements'; target: ComputerTarget }
  | { kind: 'observe'; target: ComputerTarget; purpose?: 'attachment' }
  | {
      kind: 'click';
      target: ComputerTarget;
      /** Deliver to the window's process without moving the pointer or taking focus. */
      background?: boolean;
      elementId?: string;
      x?: number;
      y?: number;
      button?: 'left' | 'right' | 'middle';
    }
  | {
      kind: 'doubleClick';
      target: ComputerTarget;
      background?: boolean;
      elementId?: string;
      x?: number;
      y?: number;
    }
  | {
      kind: 'move';
      target: ComputerTarget;
      elementId?: string;
      x?: number;
      y?: number;
      background?: boolean;
    }
  | {
      kind: 'drag';
      target: ComputerTarget;
      background?: boolean;
      elementId?: string;
      path: Array<{ x: number; y: number }>;
    }
  | {
      kind: 'type';
      target: ComputerTarget;
      elementId?: string;
      text: string;
      background?: boolean;
    }
  | {
      kind: 'key';
      target: ComputerTarget;
      elementId?: string;
      key: string;
      background?: boolean;
    }
  | {
      kind: 'scroll';
      target: ComputerTarget;
      elementId?: string;
      delta: number;
      background?: boolean;
    }
  | { kind: 'wait'; target?: ComputerTarget; ms: number }
  | { kind: 'focus'; target: ComputerTarget; background?: boolean }
  /** Move a window off screen so the task runs out of the person's way, or put it back. */
  | { kind: 'place'; target: ComputerTarget; hidden: boolean }
  | {
      /**
       * Many actions in one native round trip. `observationId` reuses one observation so a
       * long, rapid run (drawing, for example) does not re-analyze the window between steps.
       */
      kind: 'sequence';
      steps: ComputerStep[];
      observationId?: string;
      background?: boolean;
    };
/** One step of a queue. Each step names its own window, so a queue can span several. */
export type ComputerStep =
  | {
      kind: 'click';
      target: ComputerTarget;
      elementId?: string;
      x?: number;
      y?: number;
      button?: 'left' | 'right' | 'middle';
    }
  | { kind: 'doubleClick'; target: ComputerTarget; elementId?: string; x?: number; y?: number }
  | { kind: 'move'; target: ComputerTarget; elementId?: string; x?: number; y?: number }
  | {
      kind: 'drag';
      target: ComputerTarget;
      elementId?: string;
      path: Array<{ x: number; y: number }>;
    }
  | { kind: 'type'; target: ComputerTarget; elementId?: string; text: string }
  | { kind: 'key'; target: ComputerTarget; elementId?: string; key: string }
  | { kind: 'scroll'; target: ComputerTarget; elementId?: string; delta: number }
  | { kind: 'wait'; ms: number };

export interface ComputerActionResult {
  targets?: ComputerTarget[];
  elements?: ComputerElement[];
  /** PNG data, transported only as authorized model-visible image content. */
  imageBase64?: string;
  text?: string;
  /** One observation handle; pass it back as `observationId` to run a queue without re-observing. */
  observationId?: string;
  /** Present when the window changed outside this action: the agent must re-observe. */
  interference?: { kind: 'user-input' | 'window-changed'; message: string };
  /** Agent cursor inside the target as a fraction of its width and height; the person's pointer never moved. */
  cursor?: { x: number; y: number };
  /** Per step outcome for a queue. */
  steps?: Array<{ index: number; status: 'done' | 'failed'; message?: string }>;
}
/** Display evidence, not authority to perform or repeat an action. No typed text or pixels. */
export interface ComputerUseReceipt {
  version: 1;
  action: string;
  status: 'completed' | 'failed';
  target?: ComputerTarget;
  elementId?: string;
  x?: number;
  y?: number;
  button?: string;
  path?: Array<{ x: number; y: number }>;
  key?: string;
  delta?: number;
  ms?: number;
  textLength?: number;
  /** Agent cursor position in the target window (fractions of width/height), for the chat's live preview. */
  cursor?: { x: number; y: number };
  interference?: ComputerActionResult['interference'];
  message: string;
  elements?: Array<Pick<ComputerElement, 'elementId' | 'role' | 'name' | 'enabled' | 'actions'>>;
  targets?: ComputerTarget[];
  screenshot?: { id: string; expiresAt: number };
}
export interface ComputerPlatformAdapter {
  status(): Promise<ComputerPlatformStatus>;
  execute(action: ComputerAction, signal?: AbortSignal): Promise<ComputerActionResult>;
}
