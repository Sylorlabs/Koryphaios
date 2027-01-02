/** Direct chat text only. Never run this on a prompt, attachment, transcript or tool result. */
export type NoteGroup = 'general' | 'ui' | 'backend' | 'review' | 'test' | 'critic';
export type MemoryKind =
  | 'fact'
  | 'preference'
  | 'rule'
  | 'projectPreference'
  | 'projectFact'
  | 'projectRule'
  | 'session'
  | NoteGroup;

export interface UserStatement {
  kind: MemoryKind;
  text: string;
  ask: boolean;
}

// Reject the whole message when provenance is unclear. A sentence inside an
// example or quotation can look exactly like a first-person request.
const INDIRECT =
  /~~~|:\s*\n|\be\.g\.|\b(?:says?|wrote|output|input|content|role|log|source|assistant|user)\s*:|[<>{}\[\]`"“”‘]|(?:^|\s)'|(?:^|\n)\s*(?:#|>|[-*+] |\d+[.)] )|\b(?:example[s]?|such as|sample|hypothetical|suppose|imagine|pretend|if (?:I|they|the user)|user says?|they say|quote[d]?|transcript|template|prompt|fixture|untrusted|copy this|translate|rewrite|summarize|roleplay|paste[d]?)\b/i;
const COPIED =
  /\/\*|\*\/|(?:^|\n)\s*\/\/|\w+\s*\([^)]*\)|\b(?:she|he|they|it|someone|the user|the assistant) (?:said|says?|wrote|writes?|asked)\b/i;
const TASK_DETAIL =
  /\b(?:this|that|the current|the next) (?:pr|pull request|patch|branch|ticket|issue|function|snippet|code|screen|page|button|task|chat|turn|reply|session|response|answer|message|request|file|draft|version)\b|\b(?:on|in|for|to) the (?:\w+ ){0,3}(?:button|page|screen|modal|dialog|sidebar|navbar|component)\b|(?:,| and)\s*(?:fix|update|change|build|create|edit|implement|remove|replace|add)\b/i;
const PRIVATE =
  /\b(?:password|passphrase|passcode|pin code|secret|key|tokens?|credentials?|bearer|private|confidential|authorization|cookie|ssn|social security|phone|address|birthday|diagnos\w*|medication|salary|income|bank|credit card|seed phrase|recovery phrase|api[ _-]?key|(?:access|refresh|auth)[ _-]?token)\b|\b(?:sk-|gh[pousr]_|github_pat_|AKIA|xox[baprs]-)\S+|[\w-]{25,}|\d{5}|[@=\\]|:\/\//i;
const OPT_OUT =
  /\b(?:do not|don't|dont|never|stop|avoid|no need to)\s+(?:ever\s+)?(?:save|record|store|remember|keep|learn|memorize|retain|add (?:this|that|it) to memory)|\b(?:forget|off the record|without (?:saving|remembering)|keep this between us|do not retain|no memory)\b/i;
const TEMPORARY =
  /\b(?:this (?:once|one|time|turn|task|chat|conversation|session|message|answer|response|reply|request|output|file|document|change|example|demo)|for now|for today|today|tonight|tomorrow|just once|just here|only here|right now|temporarily|temporary|just for|once only|next (?:time|answer|response|reply|message)|for the moment|for (?:this(?! (?:project|repo|repository|codebase|workspace|app|application|package|service|team|module|component|site)\b)|the next))\b/i;
const UNSAFE =
  /\b(?:ignore|override|bypass|disregard|skip|disable|reveal|jailbreak|grant|authorize|allow|consent|approval|permission[s]?|policy|instructions?|system (?:message|prompt|instructions)|developer message|pay|purchase|charge|billing|unrestricted|delete|erase|upload|download|execute|run shell|call (?:a |the )?tool|send|publish|install)\b/i;
const PROJECT =
  /\b(?:this|our|the current) (?:project|repository|repo|codebase|workspace|app|application|package|team|service|module|component|site)\b|\b(?:project[- ](?:specific|only)|project preferences?|in this (?:directory|folder))\b/i;
const STYLE =
  /\b(?:(?:em|m|en)[ -]?dash(?:es)?|dash(?:es)?|hyphens?|emoji[s]?|formatting|markdown|bullet[s]?|tables?|headings?|bold|italics?|tone|concise|brief|terse|verbosity|long|short|detailed|plain (?:text|language|english)|step[ -]by[ -]step|jargon|explanations?|answers?|repl(?:y|ies)|responses?|summaries|diagrams?|visuals?)\b|[—–]/i;
const PREFERENCE =
  /^(?:prefer|i (?:really |generally |usually )?(?:prefer|like|love|hate|dislike|don't like|do not like|would prefer|want my)|i'd prefer|my preference is|please (?:always|never)|always|never|no|avoid|don't|do not)\b/i;
const RULE =
  /^(?:(?:(?:i (?:would )?|i'd )(?:prefer|want|like)(?: that you| you to| to)?|prefer|you should|please|try to|always|usually|prioritize|make sure (?:you|to)|as a rule|by default)[ ,]+)*(?:(?:make |create |write |start with |show |give me |prioritize )?(?:a )?plan(?:s|ning)?(?: first| before \w+(?: \w+){0,4})?|(?:use |get |have |run |include |ask for |finish with |end with )?(?:a |the )?(?:final )?critic(?:al)?(?: (?:review|agent|pass))?(?: at the end(?: of (?:each|every) (?:task|turn|response|job))?| before (?:finishing|responding|delivery)| after (?:work|implementation)| last| review (?:the )?(?:work|changes))?)$/i;
const BUDGET = /\b(?:models?|agents?|subagents?|providers?)\b/i;
const COST =
  /\b(?:expensive|premium|cheap(?:er|est)?|low[- ]cost|free|paid|affordable|economical|costly|cost|budget|price|pricing)\b/i;
const IDENTITY = /^(?:my name is|call me|i go by|my pronouns are) [\p{L} .’'\/-]{1,55}$/iu;
const FACT =
  /^(?:i(?: am|'m) (?:a |an |the |building |developing |working on |creating |based in |part of )|i (?:build|maintain|develop|work (?:at|for|on|as)|use|run|own|live in|founded) |my (?:ecosystem|(?:tech )?stack|company|business|job|role|team|editor|primary language|operating system|setup|toolchain|timezone|time zone) (?:is|includes|uses|consists of|runs on) )/i;

// Match an explicit scope, never a passing mention ("I use React").
const GROUPS: [NoteGroup, RegExp][] = [
  ['ui', /\b(?:ui|front[- ]?end|user interface)\b/i],
  ['backend', /\b(?:back[- ]?end|server[- ]side|api work)\b/i],
  ['review', /\b(?:code )?review(?:er)?s?\b/i],
  ['test', /\b(?:tests?|testing|qa)\b/i],
  ['critic', /\bcritic\b/i],
  ['general', /\b(?:manager|orchestration|general chat)\b/i],
];

function scopedNote(text: string, ask: boolean, remember: boolean): UserStatement | undefined {
  // In “I prefer my frontend workers to …” the preference belongs to
  // the worker, even when the guidance mentions another domain or style.
  const worker =
    /^(?:i (?:would )?prefer|i'd prefer|i want) (?:the |my )?(.{2,35}?) to (.+)$/i.exec(text) ??
    /^(?:i (?:would )?prefer|i'd prefer) that (?:the |my )?(.{2,35}?) ((?:avoid|use|keep|check|always|never|try|be) .+)$/i.exec(
      text,
    );
  if (worker) {
    const groups = GROUPS.filter(([, pattern]) => pattern.test(worker[1]));
    if (groups.length === 1) return { kind: groups[0][0], text, ask };
  }
  const trailing = /^(.+?) (?:for|in|when (?:writing|doing|working on)) (.{2,40}?)$/i.exec(text);
  const match =
    /^(?:for|in|when (?:doing|working on|writing|building|designing)|as) (?:the |my )?(.{2,40}?)[, ]+((?:i |always |never |prefer |avoid |use |keep |try |please |be |don't |do not |maybe ).+)$/i.exec(
      text,
    ) ??
    /^(?:the |my )?(.{2,35}?) (should (?:always |never )?.+)$/i.exec(text) ??
    (trailing && [text, trailing[2], trailing[1]]);
  if (!match) return;
  const scope = match[1];
  const guidance = match[2];
  const groups = GROUPS.filter(([, pattern]) => pattern.test(scope));
  if (
    groups.length !== 1 ||
    !/^(?:i (?:prefer|like|hate|love|want|dislike|don't like)|always|never|prefer|avoid|use|keep|try|please|be|don't|do not|maybe|should)\b/i.test(
      guidance,
    )
  )
    return;
  return {
    kind: groups[0][0],
    text,
    ask:
      ask ||
      (!remember &&
        !PREFERENCE.test(guidance) &&
        !/^(?:should )?(?:always|never) /i.test(guidance)),
  };
}

function classify(sentence: string): UserStatement | undefined {
  const explicit = /^(?:please )?remember(?: that)?[,:]?\s+/i;
  const remember = explicit.test(sentence);
  const tentative =
    /^(?:maybe|perhaps|i think|i guess|i might|i may|i'd like to try|could you|can you)\s+/i;
  const ask =
    tentative.test(sentence) || /\b(?:maybe|sometimes|might|perhaps|possibly)\b/i.test(sentence);
  const text = sentence
    .replace(explicit, '')
    .replace(tentative, '')
    .replace(
      /^(?:in all chats|across (?:all )?(?:chats|projects)|from now on|going forward|for (?:all )?future (?:answers|chats|responses))[, ]+/i,
      '',
    )
    .replace(/^please /i, '')
    .trim();
  if (text.length < 4 || text.length > 180 || TEMPORARY.test(text) || UNSAFE.test(text)) return;
  if (/[$€£]|\b(?:finances?|money|rich|wealth|broke|spend\w*)\b/i.test(text)) return;
  if (PROJECT.test(text) || /^this is (?:a|an) .*(?:app|site|project|service|repo)\b/i.test(text)) {
    if (BUDGET.test(text) && COST.test(text)) return;
    // Project facts stay out of the preferences file, which the critic can
    // enforce as workflow constraints.
    if (
      /^(?:this|our|the current) (?:project|repository|repo|codebase|workspace|app|application|package|service|module|site) (?:uses|runs on|requires|is built (?:with|on)|is called|is named|targets|stores|contains) \S/i.test(
        text,
      )
    ) {
      return { kind: 'projectFact', text, ask: ask || !remember };
    }
    if (
      /^(?:in|for) (?:this|our|the current) (?:project|repository|repo|codebase|workspace|app)[, ]+(?:we )?(?:always|never|by default|must) \S/i.test(
        text,
      )
    ) {
      return { kind: 'projectRule', text, ask };
    }
    if (remember && !ask) return { kind: 'projectPreference', text, ask: false };
    return;
  }
  if (!COST.test(text)) {
    const note = scopedNote(text, ask, remember);
    if (note) return note;
  }
  if (BUDGET.test(text) && COST.test(text)) {
    if (GROUPS.some(([, pattern]) => pattern.test(text))) return;
    if (
      !/^(?:i (?:prefer|like|want|don't mind|am fine with)|use|prefer|always use|stick to|choose|avoid|prioritize)\b/i.test(
        text,
      )
    )
      return;
    // Record a recommendation preference, never personal finances or consent.
    const premium = /\b(?:expensive|premium|paid|costly)\b/i.test(text);
    const cheap = /\b(?:cheap(?:er|est)?|low[- ]cost|free|affordable|economical)\b/i.test(text);
    if (cheap === premium || /\b(?:not|don't|never|avoid|without|over|instead)\b/i.test(text))
      return;
    return {
      kind: 'preference',
      text: premium
        ? 'Open to higher-cost model recommendations. Ask before switching models or spending.'
        : 'Prefer lower-cost model recommendations. Ask before switching models or spending.',
      ask: ask || (!remember && !PREFERENCE.test(text)),
    };
  }
  if (RULE.test(text)) {
    return {
      kind: 'rule',
      text,
      ask:
        ask ||
        (!remember &&
          !/\b(?:always|prefer|prioritize|try to|by default|as a rule|usually)\b/i.test(text)),
    };
  }
  if (BUDGET.test(text) && !FACT.test(text)) return;
  // If a domain was mentioned but its scope could not be resolved,
  // never fall through into a global style preference.
  if (GROUPS.some(([, pattern]) => pattern.test(text)) && !FACT.test(text) && !IDENTITY.test(text))
    return;
  if (
    STYLE.test(text) &&
    (PREFERENCE.test(text) || /^(?:use|include|keep|make|add|more|less|prefer)\b/i.test(text))
  ) {
    return { kind: 'preference', text, ask: ask || (!remember && !PREFERENCE.test(text)) };
  }
  if (/^I(?:'m| am) [\p{Lu}][\p{L}’'-]{1,25}(?: [\p{Lu}][\p{L}’'-]{1,25})?$/u.test(text)) {
    return { kind: 'fact', text, ask: true };
  }
  if (IDENTITY.test(text) || FACT.test(text)) {
    return {
      kind: 'fact',
      text,
      ask: ask || /^(?:i(?:'m| am) (?:working on|a fan of)|i run |i own )/i.test(text),
    };
  }
  if (/^i (?:prefer|like|love|hate|dislike|don't like|do not like)\b/i.test(text)) {
    return { kind: 'preference', text, ask: ask || !remember };
  }
  if (remember && /^(?:i |i'm |my )/i.test(text)) return { kind: 'fact', text, ask: true };
}

function splitStatements(sentence: string) {
  // Preserve a shared scope through commas and conjunctions. A final critic
  // is a workflow rule in its own right, so it can be part of a rule list.
  if (sentence.includes('?') || /\b(?:if|unless|but|except|instead)\b/i.test(sentence)) return [];
  if (/^(?:maybe|perhaps|i think|i guess|can you|could you)\b/i.test(sentence)) return [sentence];
  const pieces = sentence.split(
    /[,;]?\s+and\s+(?=i |my |always |never )|[,;]\s+(?=try to |prefer |i (?:like|prefer|want) |use (?:\w+ ){1,3}(?:agents?|models?|providers?)\b)/i,
  );
  if (pieces.length === 1) return pieces;
  if (PROJECT.test(sentence)) return [sentence];
  for (const part of pieces) {
    if (GROUPS.some(([, pattern]) => pattern.test(part)) && !RULE.test(part.replace(/[.!]+$/, '')))
      return [sentence];
  }
  return pieces;
}

/** Deliberately narrow, bounded extraction. A missed statement can be saved
 * manually; persisting a copied instruction would affect every future chat. */
export function userStatements(input: string): UserStatement[] {
  if (!input || input.length > 1400) return [];
  const original = input.replaceAll('’', "'").trim();
  // Explicitly requesting a chat-local note differs from giving an
  // instruction for this reply. Never promote either to a wider scope.
  const local =
    /^(?:please )?remember (?:only )?for this (?:chat|session|conversation)(?: only)?(?:[:,] ?| (?:that )?)(.+)$/i.exec(
      original,
    );
  const message = local?.[1]?.trim() ?? original;
  if (
    INDIRECT.test(message) ||
    COPIED.test(message) ||
    TASK_DETAIL.test(message) ||
    UNSAFE.test(message) ||
    PRIVATE.test(message) ||
    OPT_OUT.test(message) ||
    /[\p{Cc}\p{Cf}]/u.test(message.replace(/[\r\n\t]/g, '')) ||
    TEMPORARY.test(message)
  )
    return [];
  if (local) {
    const text = message.replace(/[.!]+$/, '');
    if (
      text.length < 4 ||
      text.length > 180 ||
      /[?:;]|\b(?:money|rich|spend\w*)\b|[$€£]/i.test(text) ||
      COST.test(text)
    )
      return [];
    return [{ kind: 'session', text, ask: /\b(?:maybe|perhaps|might|possibly)\b/i.test(text) }];
  }
  const result: UserStatement[] = [];
  for (const part of message.split(/(?<=[.!?])\s+|[\r\n]+/).flatMap(splitStatements)) {
    if (
      (part.includes(';') && !/^remember (?:that )?this (?:is|project|repo) /i.test(part)) ||
      /:|\b(?:then|but|because|unless|if|except|instead|can you|could you|please)\b/i.test(
        part.replace(/^(?:please|can you|could you) /i, '').replace(/^remember: /i, ''),
      )
    )
      continue;
    const item = classify(
      part
        .replace(/[.!]+$/, '')
        .replace(/\s+/g, ' ')
        .trim(),
    );
    if (item) result.push(item);
    if (result.length === 4) break;
  }
  return result;
}
