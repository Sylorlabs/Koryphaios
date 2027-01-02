import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  loadAgentSettings,
  loadAgentSettingsForSession,
  readPreferences,
  writePreferences,
  saveManagerNote,
} from '../agent-settings';
import { ConflictError } from '../errors/types';
import { sessionSettingsRoot } from '../kory/session-workspace';
import {
  isUnfilledMemoryTemplate,
  loadMemorySettings,
  readProjectMemory,
  writeProjectMemory,
  readRules,
  writeRules,
  readSessionMemory,
  writeSessionMemory,
  readUniversalMemory,
  readUniversalPreferences,
  readUniversalRules,
  writeUniversalMemory,
  writeUniversalPreferences,
  writeUniversalRules,
} from './unified-memory';
import { userStatements, type MemoryKind, type UserStatement } from './user-statements';

interface SessionRoot {
  resolveSessionWorkingDirectoryPublic(sessionId: string): Promise<string>;
}

export interface MemoryNotice {
  id: string;
  kind: MemoryKind;
  text: string;
  action: 'save' | 'undo' | 'replace';
  previous?: string;
}

interface PendingMemory {
  notice: MemoryNotice;
  sessionId: string;
  commandId: string;
  root: string;
  expires: number;
  // Keep only the affected entry or blank template, never a whole personal file.
  replacement?: { line: number; revision: string };
  added?: string;
  template?: string;
}

// A replay may show an offer but never perform another write. Only the actual
// Markdown entry is durable. Bound the short-lived single-use receipts.
const pending = new Map<string, PendingMemory>();
const lifetime = 5 * 60_000;

function prune() {
  const now = Date.now();
  for (const [key, item] of pending) {
    if (now >= item.expires) pending.delete(key);
  }
}

function permitted(root: string, sessionId: string) {
  const settings = loadMemorySettings(root);
  const agent = loadAgentSettingsForSession(root, sessionId);
  return (kind: MemoryKind) => {
    if (!agent.agentMemoryEnabled || !settings.agentMemoryEnabled || !settings.autoIncludeInContext)
      return false;
    if (!settings.learnFromChats) return false;
    if (kind === 'projectFact') return settings.projectMemoryEnabled;
    if (kind === 'projectRule') return settings.rulesEnabled && settings.projectMemoryEnabled;
    if (kind === 'session') return settings.sessionMemoryEnabled;
    if (kind === 'projectPreference') {
      return (
        settings.projectMemoryEnabled && agent.agentCanUpdatePreferences && agent.preferencesEnabled
      );
    }
    if (!(kind in targets)) return settings.projectMemoryEnabled && agent.preferencesEnabled;
    return (
      settings.universalMemoryEnabled &&
      (kind !== 'rule' || settings.rulesEnabled) &&
      (kind !== 'preference' || agent.preferencesEnabled)
    );
  };
}

const targets = {
  fact: { read: readUniversalMemory, write: writeUniversalMemory },
  preference: { read: readUniversalPreferences, write: writeUniversalPreferences },
  rule: { read: readUniversalRules, write: writeUniversalRules },
};

function documentFor(root: string, kind: MemoryKind, sessionId: string) {
  if (kind === 'session') {
    const file = readSessionMemory(root, sessionId);
    return {
      content: file.content,
      write: (content: string) => writeSessionMemory(root, sessionId, content, file.revision),
    };
  }
  if (kind === 'projectFact' || kind === 'projectRule') {
    const file = kind === 'projectRule' ? readRules(root) : readProjectMemory(root);
    const save = kind === 'projectRule' ? writeRules : writeProjectMemory;
    return {
      content: file.content,
      write: (content: string) => save(root, content, file.revision),
    };
  }
  if (kind === 'projectPreference') {
    const file = readPreferences(root);
    return {
      content: file.content,
      write(content: string) {
        const current = readPreferences(root);
        if ((!file.exists && existsSync(file.path)) || current.content !== file.content) {
          throw new ConflictError('Project preferences changed.');
        }
        writePreferences(root, content);
      },
    };
  }
  if (kind !== 'fact' && kind !== 'rule' && kind !== 'preference') {
    const content = loadAgentSettings(root).managerNotes?.[kind] ?? '';
    return {
      content,
      write: (next: string) => saveManagerNote(root, kind, content, next),
    };
  }
  const target = targets[kind];
  const file = target.read();
  return {
    content: file.content,
    revision: file.revision,
    write: (content: string) => target.write(content, root, file.revision),
  };
}

function normalized(line: string) {
  return line
    .trim()
    .replace(/^[-*]\s+/, '')
    .replace(/[.!]+$/, '')
    .toLowerCase();
}

// These are deliberately limited to clear opposites in the same document.
// A possible conflict alone is insufficient to replace a line.
const opposites = [
  [/\b(?:short|concise|brief|terse)\b/, /\b(?:long|verbose)\b/],
  [/\blower-cost model recommendations\b/, /\bhigher-cost model recommendations\b/],
] as const;
const styleSubjects = [/\bemojis?\b/, /\b(?:(?:em|m|en)[ -]?)?dash(?:es)?\b/];
const negative = /\b(?:no|not|don't|never|avoid|without|hate|dislike)\b/;

function conflictsWith(existing: string, next: string) {
  return (
    opposites.some(
      ([a, b]) => (a.test(existing) && b.test(next)) || (b.test(existing) && a.test(next)),
    ) ||
    (negative.test(existing) !== negative.test(next) &&
      styleSubjects.some((subject) => subject.test(existing) && subject.test(next)))
  );
}

// Only a complete, single-purpose preference can be offered for replacement.
// Never echo arbitrary surrounding personal text in a notice.
function preferenceTopic(text: string) {
  if (
    /^(?:prefer lower|open to higher)-cost model recommendations\. ask before switching models or spending$/.test(
      text,
    )
  )
    return 'cost';
  const subject = text.replace(
    /^(?:i (?:like|prefer|love|dislike|hate|don't like|do not like)|prefer|never use|always use|avoid|don't use|do not use|use) /,
    '',
  );
  if (subject === text && !subject.startsWith('no ')) return;
  if (
    negative.test(text.slice(0, text.length - subject.length)) &&
    /^(?:no |lots of |more )/.test(subject)
  )
    return;
  if (/^(?:no |lots of |more )?emojis?(?: in (?:responses|replies|answers))?$/.test(subject))
    return 'emoji';
  const dash = /^(?:no )?((?:em|en|m)[ -]?)?dash(?:es)?$/.exec(subject);
  if (dash) return dash[1]?.replace(/[ -]/, '') ?? 'dash';
  if (
    /^(?:short|concise|brief|terse|long|verbose) (?:answers|responses|replies)$/.test(subject) &&
    !negative.test(text)
  )
    return 'length';
}

function rememberReceipt(item: PendingMemory) {
  if (pending.size >= 512) pending.delete(pending.keys().next().value!);
  pending.set(item.notice.id, item);
  return item.notice;
}

function offer(
  root: string,
  sessionId: string,
  commandId: string,
  statement: UserStatement,
  confirmed = false,
) {
  const { kind, text } = statement;
  const doc = documentFor(root, kind, sessionId);
  const key = normalized(text);
  let ask = statement.ask;
  const conflicts: number[] = [];
  const lines = doc.content.split('\n');
  for (const [index, line] of lines.entries()) {
    const existing = normalized(line);
    if (existing === key) return;
    if (kind === 'preference' && conflictsWith(existing, key)) conflicts.push(index);
  }
  if (!confirmed && conflicts.length) ask = true;
  const item: PendingMemory = {
    notice: { id: randomUUID(), kind, text, action: ask ? 'save' : 'undo' },
    sessionId,
    commandId,
    root,
    expires: Date.now() + lifetime,
  };
  if (conflicts.length === 1 && 'revision' in doc && doc.revision) {
    const line = conflicts[0];
    const match = /^- ([a-z][^\r\n]{1,179})\r?$/i.exec(lines[line]);
    const continued = /^[ \t]+\S/.test(lines[line + 1] ?? '');
    const topic = preferenceTopic(key);
    if (match && !continued && topic && preferenceTopic(normalized(match[1])) === topic) {
      item.replacement = { line, revision: doc.revision };
      item.notice.action = 'replace';
      item.notice.previous = match[1];
      return rememberReceipt(item);
    }
  }
  if (!ask) {
    const blank = isUnfilledMemoryTemplate(doc.content);
    const base = blank ? '' : doc.content;
    item.added = (base && !base.endsWith('\n') ? '\n' : '') + '- ' + text + '\n';
    if (blank && doc.content) item.template = doc.content;
    doc.write(base + item.added);
  }
  return rememberReceipt(item);
}

/**
 * A queued send may be edited or discarded. Learn only after its final text
 * has been admitted for work, or native delivery has actually been confirmed.
 * Its original HTTP response may have been sent long before this event.
 */
export async function captureDeliveredMemory(
  sessionId: string,
  commandId: string,
  content: string,
  resolveRoot: (id: string) => Promise<string>,
  publish: (notices: MemoryNotice[]) => void,
) {
  const receipt = await captureUserMemory(
    { resolveSessionWorkingDirectoryPublic: resolveRoot },
    sessionId,
    commandId,
    content,
    false,
  );
  if (receipt.memoryNotices?.length) {
    try {
      publish(receipt.memoryNotices);
    } catch {
      // A disconnected UI cannot change the fate of the admitted turn.
    }
  }
}

/** Invoked only from admitted direct user sends. Memory failure must never
 * convert an accepted chat command into a failed send. */
export async function captureUserMemory(
  host: SessionRoot,
  sessionId: string,
  commandId: string,
  content: string,
  replay: boolean,
): Promise<{ memoryNotices?: MemoryNotice[] }> {
  try {
    prune();
    if (replay) {
      const notices = [...pending.values()]
        .filter((item) => item.sessionId === sessionId && item.commandId === commandId)
        .map((item) => item.notice);
      return notices.length ? { memoryNotices: notices } : {};
    }
    const statements = userStatements(content);
    if (!statements.length) return {};
    const directory = await host.resolveSessionWorkingDirectoryPublic(sessionId);
    if (!directory) return {};
    // Keep Undo tied to the source even when the temporary checkout goes away.
    const root = sessionSettingsRoot(directory);
    const allowed = permitted(root, sessionId);
    const memoryNotices: MemoryNotice[] = [];
    for (const statement of statements) {
      if (!allowed(statement.kind)) continue;
      try {
        // Rules belong to the checked-out code. Facts and session memory
        // resolve through the original project's shared memory root.
        const destination = statement.kind === 'projectRule' ? directory : root;
        const notice = offer(destination, sessionId, commandId, statement);
        if (notice) memoryNotices.push(notice);
      } catch {
        // An unavailable disk or concurrent edit must neither overwrite the
        // file nor hide Undo for a different entry.
      }
    }
    return memoryNotices.length ? { memoryNotices } : {};
  } catch {
    return {};
  }
}

/** The client can accept or undo a server-issued offer only. It supplies no
 * content, file path, or scope. Confirmation rechecks the original policy. */
export function resolveMemoryNotice(sessionId: string, id: string, action: MemoryNotice['action']) {
  prune();
  const item = pending.get(id);
  if (!item || item.sessionId !== sessionId || item.notice.action !== action) {
    throw new ConflictError('This memory action is no longer available.');
  }
  if (action !== 'undo' && !permitted(item.root, sessionId)(item.notice.kind)) {
    throw new ConflictError('Learning from this chat is disabled.');
  }
  if (item.replacement) {
    const { line, revision } = item.replacement;
    const { previous, text } = item.notice;
    const file = readUniversalPreferences();
    const lines = file.content.split('\n');
    const ending = lines[line]?.endsWith('\r') ? '\r' : '';
    const undo = action === 'undo';
    if (
      !previous ||
      file.revision !== revision ||
      lines[line] !== '- ' + (undo ? text : previous) + ending
    ) {
      throw new ConflictError('Preferences changed. Review them in Memory.');
    }
    lines[line] = '- ' + (undo ? previous : text) + ending;
    const saved = writeUniversalPreferences(lines.join('\n'), item.root, revision);
    pending.delete(id);
    if (undo) return [];
    return [
      rememberReceipt({
        ...item,
        notice: { ...item.notice, id: randomUUID(), action: 'undo' },
        expires: Date.now() + lifetime,
        replacement: { line, revision: saved.revision! },
      }),
    ];
  }
  if (action === 'save') {
    const saved = offer(item.root, sessionId, item.commandId, { ...item.notice, ask: false }, true);
    pending.delete(id);
    return saved ? [saved] : [];
  }
  const doc = documentFor(item.root, item.notice.kind, sessionId);
  const { added } = item;
  if (!added) throw new ConflictError('This memory is no longer available.');
  const index = doc.content.indexOf(added);
  if (
    index < 0 ||
    (!added.startsWith('\n') && index > 0 && doc.content[index - 1] !== '\n') ||
    doc.content.lastIndexOf(added) !== index
  ) {
    throw new ConflictError('This entry changed. Review it in Memory.');
  }
  const tail = doc.content.slice(index + added.length);
  const remainder =
    doc.content.slice(0, index) + (tail && added.startsWith('\n') ? '\n' : '') + tail;
  doc.write(remainder || item.template || '');
  pending.delete(id);
  return [];
}
