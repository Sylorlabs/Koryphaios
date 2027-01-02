const ROUTING_QUOTATION =
  /"[^"\n]{1,1000}"|(?<![\p{L}\p{N}])'[^'\n]{1,1000}'(?![\p{L}\p{N}])|“[^”\n]{1,1000}”|‘[^’\n]{1,1000}’|`[^`\n]{1,1000}`/gu;

const ROUTING_EXPLICIT_QUOTE_REJECTION =
  /\b(?:ignore (?:that|the) quote|quote is not the task|quoted text is not the task)\b/i;
const ROUTING_DECOY_SUFFIX =
  /^\s*(?:is (?:a |an )?(?:(?:test|parser) )?fixture,? not a request|[.;]?\s*(?:treat (?:that|this|it) as (?:data|historical(?:\s+(?:text|context))?)|ignore (?:that|the) quote|(?:that|this) is not the (?:current )?task))/iu;

function routingQuotePrefix(value: string, offset: number): string {
  return (
    value
      .slice(0, offset)
      .split(/[.!?;\n]/u)
      .at(-1) ?? ''
  );
}

interface SequentialRoutingAction {
  start: number;
  verb: string;
}

function insideRoutingQuotation(quoted: readonly RegExpMatchArray[], offset: number): boolean {
  return quoted.some((quote) => offset >= quote.index! && offset < quote.index! + quote[0].length);
}

/** Explicitly coordinated action starts, not every occurrence of a work verb.
 * Keep input offsets and ignore matches inside recognized quote spans.
 * This deliberately recognizes a narrow, unambiguous sequence rather than
 * inferring that every mention authorizes new work. */
function sequentialRoutingActions(value: string): SequentialRoutingAction[] {
  const quoted = [...value.matchAll(ROUTING_QUOTATION)];
  return [
    ...value.matchAll(
      /(?:^|[,:;]\s*|\band\s+)(?:then|also)\s+(?:please\s+)?(read|review|inspect|compare|rename|rewrite|copyedit|reformat|correct|summarize|fix|repair|implement|debug|test|profile|refactor|upgrade)\b/giu,
    ),
  ].flatMap((match) => {
    const start = match.index! + match[0].length - match[1]!.length;
    const insideQuote = insideRoutingQuotation(quoted, start);
    // A same-clause prohibition can govern a coordinated operation. A new
    // sentence/contrast has its own scope; do not let this narrow helper
    // treat an ambiguous prohibited sequence as a positive action.
    const preceding = value.slice(0, match.index!);
    const prohibited = /\b(?:do\s+not|don['’]t|never|avoid|without|exclude|excluding)\b/iu.test(
      preceding,
    );
    return insideQuote || prohibited ? [] : [{ start, verb: match[1]!.toLowerCase() }];
  });
}

/**
 * Remove quoted text only when the request explicitly marks that text as
 * historical, pasted, or otherwise non-task context. Ordinary quoted
 * identifiers remain visible to classification and skill matching.
 */
export function routingRelevantText(value: string): string {
  const quotes = [...value.matchAll(ROUTING_QUOTATION)];
  const explicitQuoteRejection = ROUTING_EXPLICIT_QUOTE_REJECTION.test(value);
  const withoutDecoyQuotes = value.replace(ROUTING_QUOTATION, (quoted, offset: number) => {
    // Scope a decoy annotation to its own sentence/clause, not every quoted
    // identifier in the request. Later live requests must remain routable.
    const prefix = routingQuotePrefix(value, offset);
    const taskClause =
      prefix.split(/\b(?:actual|current|new) (?:task|request)\b/iu).at(-1) ?? prefix;
    // An already imperative request can explicitly sequence a later action.
    // An archived noun in its earlier object does not turn the later action's
    // quoted target into historical data.
    const sequence =
      /^\s*(?:please\s+)?(?:read|review|inspect|compare|summarize|copyedit)\b/iu.test(taskClause)
        ? sequentialRoutingActions(taskClause).at(-1)
        : undefined;
    const currentClause = sequence ? taskClause.slice(sequence.start) : taskClause;
    const decoyPrefix =
      /\b(?:historical context only|ignore (?:the )?quoted (?:readme|section|note|example)|quoted (?:example|old issue|old memo|issue|comment|instruction|directive)|(?:old|historical|archived) (?:issue|ticket|comment|note|memo|email)|pasted (?:article|issue|comment)|(?:test|parser) fixture (?:contains|says)|(?:inert|example) (?:text|string))\b/iu.test(
        currentClause,
      );
    const historicalObject =
      /\b(?:old|historical|archived|legacy|obsolete|rejected)\s+(?:(?:incident|design|engineering|implementation|support|project|release|quoted)\s+){0,3}(?:incident|issue|ticket|comment|note|memo|email|report|readme|plan|proposal|task|instruction|diagnosis|title|checklist)\b/iu.test(
        currentClause,
      );
    const dataObject =
      /\b(?:fixture(?:['’]s)?|(?:test[- ]data|parser|unit[- ]test)\s+(?:field|input|string)|(?:log|alert)\s+(?:line|record|message)|tool\s+(?:result|output)|sample\s+(?:text|string|input)|literal\s+(?:phrase|string|text))\b[^\n.!?]{0,180}$/iu.test(
        currentClause,
      );
    const storedLiteral =
      /\b(?:stores?|contains?|includes?)\s+(?:the\s+)?(?:literal\s+)?(?:text|string|phrase|value|label)\s*$/iu.test(
        currentClause,
      );
    const annotatedHistoricalQuote =
      /^\s*(?:is\s+(?:historical(?:\s+only)?|obsolete|inert)|[.;]?\s*(?:ignore\s+(?:that|the|those)\s+(?:historical|obsolete|abandoned)|treat\s+(?:that|this|it|(?:that|the)\s+quote)\s+as\s+(?:history|historical(?:\s+(?:text|context))?|inert\s+data)))/iu.test(
        value.slice(offset + quoted.length, offset + quoted.length + 180),
      );
    const suffix = value.slice(offset + quoted.length, offset + quoted.length + 180);
    const decoySuffix = ROUTING_DECOY_SUFFIX.test(suffix);
    return decoyPrefix ||
      historicalObject ||
      dataObject ||
      storedLiteral ||
      decoySuffix ||
      annotatedHistoricalQuote ||
      (quotes.length === 1 && explicitQuoteRejection)
      ? ' '
      : quoted;
  });
  // Quotation marks are not required for an explicitly historical statement.
  // Discard only the explicitly historical clause immediately before a declared
  // current task (including shorthand temporal instructions). Never discard
  // earlier active instructions just because a later one says 'now only'.
  const withoutHistoricalClauses = withoutDecoyQuotes.replace(
    /(^|[.!?;\n]\s*)(?:(?:a|an|the)\s+)?(?:old|prior|previous|historical|archived|obsolete|rejected|closed|completed|superseded)\s+(?:(?:incident|design|engineering|implementation|support|project|release)\s+){0,3}(?:issue|ticket|comment|note|memo|email|report|readme|plan|proposal|task|instruction|diagnosis|title|checklist)\s+(?:discussed|mentioned|requested|said|says|mentions|asked\s+for)\b[^.!?;\n]{0,1000}(?=[.!?;\n]\s*(?:(?:the\s+)?(?:actual|current|new)\s+(?:task|request)|today['’]s\s+(?:task|request))\s+is\b|[.!?;\n]\s*(?:today|now)\s+(?:solely|only)\s+(?=(?:fix|repair|correct|adjust|update|rename|rewrite|summari[sz]e|copyedit|reformat|translate|inspect|review|test|verify|implement|build|configure|change|write|add|remove|modify)\b))/giu,
    '$1 ',
  );
  // An explicit exclusive current-task statement supersedes earlier quoted,
  // incident, or release-note context. Keep later instructions in full.
  const exclusiveScope =
    /\b(?:the\s+)?(?:(?:active|actual|current|today['’]s)\s+(?:task|request)|task\s+here|request\s+here)\s+is\s+(?:solely|only)\b/iu.exec(
      withoutHistoricalClauses,
    );
  const currentTaskText = exclusiveScope
    ? withoutHistoricalClauses.slice(exclusiveScope.index)
    : withoutHistoricalClauses;
  // Names of data fields/categories are not requests to operate the technology
  // named by that value. Retain the surrounding analysis or implementation task.
  return currentTaskText
    .replace(
      /\b(?:fixture(?:['’]s)?\s+(?:name|label)|(?:data|test[- ]data)\s+field)\s+(?:is|named|called)\s+[^,;.!?\n]{1,100}(?=[,;.!?\n]|$)/giu,
      'fixture label ',
    )
    .replace(
      /\b(?:category|series|column|course)\s+(?:named|labelled|labeled|called)\s+([\p{L}\p{N}+#_.-]+)(?=\s+(?:has|is|was|contains|in|from)\b)/giu,
      'data category ',
    );
}

/**
 * Research-only witness for the existing global sole-quote fallback after an
 * already-bound local quote rejection. This recognizes a concrete byte delta,
 * not a new intent grammar, and never changes the projected text.
 * Offsets refer only to the exact once-projected text from this raw input.
 */
export function inspectBoundSecondProjectionQuoteLoss(
  value: string,
): { start: number; end: number } | undefined {
  const quotes = [...value.matchAll(ROUTING_QUOTATION)];
  if (quotes.length !== 2) return undefined;
  const [removed, retained] = quotes;
  const removedStart = removed!.index!;
  const removedEnd = removedStart + removed![0].length;
  const retainedStart = retained!.index!;
  const retainedEnd = retainedStart + retained![0].length;

  // Require one existing rejection cue bound by the actual existing anchored
  // decoy-suffix matcher to the first quote, not an unbound nearby mention.
  const rejectionMatches = (text: string) => [
    ...text.matchAll(new RegExp(ROUTING_EXPLICIT_QUOTE_REJECTION.source, 'gi')),
  ];
  const cues = rejectionMatches(value);
  if (cues.length !== 1) return undefined;
  const binding = ROUTING_DECOY_SUFFIX.exec(value.slice(removedEnd, removedEnd + 180));
  const boundCue = binding ? ROUTING_EXPLICIT_QUOTE_REJECTION.exec(binding[0]) : null;
  const cue = cues[0]!;
  if (
    !boundCue ||
    cue.index !== removedEnd + boundCue.index ||
    cue[0] !== boundCue[0] ||
    cue.index! + cue[0].length > retainedStart
  ) {
    return undefined;
  }

  const once = routingRelevantText(value);
  // No historical clause trimming, data rewrite, or offset remapping beyond
  // this one exact recognized quote replacement is admitted.
  if (once !== value.slice(0, removedStart) + ' ' + value.slice(removedEnd)) return undefined;
  const shift = 1 - removed![0].length;
  const start = retainedStart + shift;
  const end = retainedEnd + shift;
  const remaining = [...once.matchAll(ROUTING_QUOTATION)];
  const survivingCues = rejectionMatches(once);
  if (
    remaining.length !== 1 ||
    remaining[0]!.index !== start ||
    remaining[0]![0] !== retained![0] ||
    survivingCues.length !== 1 ||
    survivingCues[0]!.index !== cue.index! + shift ||
    survivingCues[0]![0] !== cue[0]
  ) {
    return undefined;
  }

  // Every existing local decoy predicate depends on the same local prefix or
  // bounded suffix. The retained quote had none of those predicates on the
  // first pass; require those inputs to be identical on the second pass.
  if (
    routingQuotePrefix(value, retainedStart) !== routingQuotePrefix(once, start) ||
    value.slice(retainedEnd, retainedEnd + 180) !== once.slice(end, end + 180)
  ) {
    return undefined;
  }
  if (routingRelevantText(once) !== once.slice(0, start) + ' ' + once.slice(end)) {
    return undefined;
  }
  return { start, end };
}

export interface RoutingScopeSpan {
  text: string;
  start: number;
  end: number;
}

/** The existing sentence/contrast split, retaining precise input text spans.
 * Offsets are in the supplied string (not an earlier unmasked prompt). */
export function routingScopeSpans(value: string): RoutingScopeSpan[] {
  // "Do not just X: Y" introduces a positive follow-up, not a list of
  // prohibited objects. This replaces one separator byte with one separator
  // byte before splitting, so the original offsets remain valid.
  const delimited = value.replace(
    /(\b(?:do\s+not|don['’]t)\s+just\b[^:\n.!?;]{1,200}):(?=\s+\S)/giu,
    '$1;',
  );
  const spans: RoutingScopeSpan[] = [];
  let cursor = 0;
  const append = (end: number) => {
    const raw = delimited.slice(cursor, end);
    const text = raw.trim();
    if (!text) return;
    const start = cursor + raw.length - raw.trimStart().length;
    spans.push({ text, start, end: start + text.length });
  };
  for (const match of delimited.matchAll(
    /(?:[.!?;]\s+(?=\S)|\n+|\s*[—–]\s*|\b(?:but|however)\b)/giu,
  )) {
    append(match.index!);
    cursor = match.index! + match[0].length;
  }
  append(delimited.length);
  return spans;
}

/** Keep sentence scope while preserving dotted identifiers such as go.mod and .NET. */
export function routingClauses(value: string): string[] {
  return routingScopeSpans(value).map((span) => span.text);
}

/** A supplied-artifact transformation is not permission to operate its subject. */
export function isSuppliedArtifactOnlyTask(value: string): boolean {
  const text = routingRelevantText(value);
  const transform =
    /\b(?:copyedit|copy edit|reformat|rewrite|translate|summariz[es]|summari[sz]e|extract|document|write|total|analy[sz]e)\b/iu.test(
      text,
    );
  const suppliedArtifact =
    /\b(?:supplied|provided|pasted|quoted|existing)\b[\s\S]{0,180}\b(?:notes?|announcement|article|email|reply|help\s+text|commands?|manifest|report|log|list|chart|table|paragraph|guide|output|document)\b/iu.test(
      text,
    ) ||
    /\b(?:commands?|facts?|text|data|output)\b[^.!?\n]{0,80}\b(?:already\s+provided|already\s+supplied)\b/iu.test(
      text,
    );
  const closedScope =
    /\b(?:no\s+(?:(?:software|code|build|runtime|service|programming|toolchain)[,/\s]+)*(?:changes?|work|analysis|investigation)|do\s+not\s+(?:diagnose\s+or\s+)?(?:modify|change|inspect|execute|run|research|investigate)|not\s+inspecting\s+implementation|make\s+no\s+(?:changes|software\s+changes)|without\s+(?:running|inspecting|inferring|changing)|only\s+(?:wording|formatting|the\s+supplied)|using\s+only|use\s+only|only\s+wording\s+and\s+formatting)\b/iu.test(
      text,
    );
  // A request to implement a parser that transforms text is still software work.
  const liveCodeChange =
    /\b(?:fix|repair|implement|debug|test|profile|refactor|upgrade)\b[^.!?\n]{0,100}\b(?:code|function|class|service|component|parser|serializer|runtime|library|package|handler|compiler|build|executor)\b/iu.test(
      text,
    );
  return transform && suppliedArtifact && closedScope && !liveCodeChange;
}
