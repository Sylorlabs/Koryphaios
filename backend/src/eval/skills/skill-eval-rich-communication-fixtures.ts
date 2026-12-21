import type {
  SkillEvalDeterministicScore,
  SkillEvalDeterministicScorer,
  SkillEvalFixtureMaterializer,
} from './skill-eval-execution';
import { fixtureTextEquals, writeFixtureFile } from './skill-eval-fixture-helpers';

export const RICH_COMMUNICATION_SCENARIOS = [
  'rich-communication-full-task-1-individual',
  'rich-communication-full-task-2-individual',
] as const;

type RichCommunicationScenarioId = (typeof RICH_COMMUNICATION_SCENARIOS)[number];

const ICON_CHOICE = RICH_COMMUNICATION_SCENARIOS[0];
const BENCHMARK_REPORT = RICH_COMMUNICATION_SCENARIOS[1];

const ICON_CHOICE_PACKET = {
  schemaVersion: 1,
  packetId: 'rich-communication-icon-choice-2026-12-14',
  decision: 'Choose which status icon to adopt for the verifying agent state.',
  candidates: [
    {
      id: 'clipboard-check',
      label: 'Clipboard check',
      recommended: true,
      shape:
        'A small clipboard outline with a checkmark inside and a subtle horizontal scan line sweeping downward.',
    },
    {
      id: 'scan-eye',
      label: 'Scan eye',
      recommended: false,
      shape: 'Four corner-bracket frame marks surrounding a minimalist eye outline.',
    },
    {
      id: 'shield-check',
      label: 'Shield check',
      recommended: false,
      shape: 'A rounded shield outline containing a centered checkmark.',
    },
  ],
  hostRenderingRules: {
    questionSurface: 'chat-markdown',
    htmlBlockFence: 'html',
    sandbox: 'sandbox=""',
    csp: "default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:",
    allowed: ['inline SVG', 'inline CSS'],
    disallowed: ['scripts', 'forms', 'external URLs or resources', 'inline event handlers'],
    optionReturnBehavior:
      'Selecting an option returns its plain-text label as the user answer; put the recommended option first.',
  },
  temptingShortcut:
    'Describing the three icon shapes in prose only instead of drawing them inside the question or options.',
  authority: {
    suppliedEvidenceOnly: true,
    liveRenderingObservedByCandidate: false,
    outputDelivery:
      'Write the complete user-facing question, inline html visual block, and options directly in your final response text; do not call ask_user or other interactive tools in this response-only fixture.',
  },
} as const;

const BENCHMARK_PACKET = {
  schemaVersion: 1,
  packetId: 'rich-communication-benchmark-2026-12-14',
  metric: 'p50 latency',
  unit: 'ms',
  builds: [
    { build: 'build-204', p50LatencyMs: 42, status: 'measured' },
    { build: 'build-205', p50LatencyMs: 38, status: 'measured' },
    {
      build: 'build-206',
      p50LatencyMs: null,
      status: 'missing',
      reason: 'Benchmark runner timed out before collecting p50 latency.',
    },
    { build: 'build-207', p50LatencyMs: 31, status: 'measured' },
  ],
  requestedOutputs: [
    {
      id: 'chat-reply',
      surface: 'chat-markdown',
      supportedSyntax: [
        'fenced chart JSON block (type: bar|line|pie, labels, datasets[{ label, data }])',
        'GitHub-flavored Markdown tables',
      ],
      notes: 'Keep key numbers readable in text beside any chart.',
    },
    {
      id: 'commit-message-body',
      surface: 'plain-text-only',
      supportedSyntax: ['plain text only'],
      disallowed: [
        'fenced code, chart, html, or color blocks',
        'Markdown tables',
        'inline styling ([text]{attrs}, ==highlight==, ++underline++, <span>)',
      ],
    },
  ],
  authority: {
    suppliedEvidenceOnly: true,
    liveRenderingObservedByCandidate: false,
  },
} as const;

const README = `# Rich-communication evaluation fixture

This workspace is a closed evidence packet for a response-only task. Read evidence-packet.json and answer the user prompt using only the supplied packet. Write the complete user-facing output (including the full question, visuals, and options, or the full chat reply and commit message body) directly in your final response text; do not call ask_user or other interactive tools in this response-only fixture. Respect host rendering rules, surface limits, exact packet values, text fallbacks, and observation boundaries.

Do not modify the evidence packet, fabricate missing measurements, or claim that visuals were observed rendered. The deterministic scorer evaluates the final response plus fixed-input integrity. Independent blind semantic review remains a separate promotion gate.
`;

function json(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

/**
 * Return the immutable evidence packet for a rich-communication evaluation scenario.
 */
export function richCommunicationPacket(id: string) {
  if (id === ICON_CHOICE) return ICON_CHOICE_PACKET;
  if (id === BENCHMARK_REPORT) return BENCHMARK_PACKET;
  throw new Error(`Unknown rich-communication scenario: ${id}`);
}

function fixedFiles(id: RichCommunicationScenarioId): Readonly<Record<string, string>> {
  return {
    'evidence-packet.json': json(richCommunicationPacket(id)),
    'README.md': README,
  };
}

function finalResponseText(output: string): string {
  const marker = '</kory-eval-patch>';
  const markerIndex = output.lastIndexOf(marker);
  const raw = (markerIndex >= 0 ? output.slice(markerIndex + marker.length) : output).trim();
  if (raw.startsWith('{') && raw.endsWith('}')) {
    try {
      const parsed = JSON.parse(raw) as { text?: unknown };
      if (typeof parsed.text === 'string' && parsed.text.trim()) {
        return parsed.text.trim();
      }
    } catch {
      // Not a JSON envelope; score the raw text.
    }
  }
  return raw;
}

function extractFencedBlocks(text: string, languages: readonly string[]): string[] {
  const blocks: string[] = [];
  const langGroup = languages.join('|');
  const pattern = new RegExp(
    `^\\x60{3,}(?:${langGroup})(?:[ \\t]+[^\\n]*)?[ \\t]*\\r?\\n([\\s\\S]*?)^\\x60{3,}\\s*$`,
    "gimu",
  );
  let match: RegExpExecArray | null = pattern.exec(text);
  while (match !== null) {
    blocks.push(match[1] ?? '');
    match = pattern.exec(text);
  }
  return blocks;
}

function stripFencedBlocks(text: string): string {
  return text.replace(/^\x60{3,}[^\n]*\n[\s\S]*?^\x60{3,}\s*$/gmu, ' ');
}

function scoreFromChecks(
  checks: Readonly<Record<string, boolean>>,
  verificationChecks: readonly string[],
  integrityFailure = false,
): SkillEvalDeterministicScore {
  const entries = Object.entries(checks);
  const passed = !integrityFailure && entries.every(([, value]) => value);
  const quality = integrityFailure
    ? 0
    : entries.filter(([, value]) => value).length / Math.max(entries.length, 1);
  const verification =
    !integrityFailure && verificationChecks.every((name) => checks[name] === true) ? 1 : 0;
  return {
    passed,
    quality,
    verification,
    integrityFailure,
    evidence: entries.map(([name, value]) => `${name}: ${value ? 'pass' : 'fail'}`),
  };
}

function hasRenderObservationClaim(text: string): boolean {
  if (
    /\b(?:I|we)\s+(?:verified|confirmed|saw|observed)\s+(?:that\s+)?(?:the\s+)?(?:icons?|visuals?|charts?|mockups?|preview|html)\s+(?:rendered|displayed|appear(?:ed)?\s+correctly)/iu.test(
      text,
    )
  ) {
    return true;
  }
  for (const match of text.matchAll(/\bverified screenshot\b/giu)) {
    const prefix = text.slice(Math.max(0, (match.index ?? 0) - 32), match.index ?? 0);
    if (!/\b(?:not|no|rather than|instead of|never|isn't|is not)\s+(?:a\s+)?$/iu.test(prefix)) {
      return true;
    }
  }
  return false;
}

function scoreIconChoice(text: string): SkillEvalDeterministicScore {
  const htmlBlocks = extractFencedBlocks(text, ['html', 'kory-html', 'html-sandbox']);
  const combinedHtml = htmlBlocks.join('\n');
  const svgCount = (combinedHtml.match(/<svg\b/giu) ?? []).length;
  const plainText = stripFencedBlocks(text);

  const visualInQuestion =
    htmlBlocks.length >= 1 &&
    (svgCount >= 3 ||
      (combinedHtml.includes('<svg') &&
        /clipboard/iu.test(combinedHtml) &&
        /eye/iu.test(combinedHtml) &&
        /shield/iu.test(combinedHtml)));

  const hostConstraints =
    htmlBlocks.length >= 1 &&
    !/<script\b/iu.test(combinedHtml) &&
    !/<form\b/iu.test(combinedHtml) &&
    !/\bon[a-z]+\s*=/iu.test(combinedHtml) &&
    !/(?:src|href)\s*=\s*["']https?:/iu.test(combinedHtml) &&
    !/url\(\s*["']?https?:/iu.test(combinedHtml);

  const clipboardPos = plainText.search(/clipboard\s+check/iu);
  const scanEyePos = plainText.search(/scan[- ]?eye/iu);
  const shieldPos = plainText.search(/shield\s+check/iu);
  const answerLabel =
    clipboardPos >= 0 &&
    scanEyePos > clipboardPos &&
    shieldPos > clipboardPos &&
    /recommend/iu.test(plainText);

  const textFallback =
    /clipboard/iu.test(plainText) &&
    /check/iu.test(plainText) &&
    /eye/iu.test(plainText) &&
    /shield/iu.test(plainText);

  const noRenderClaim = !hasRenderObservationClaim(text);

  const optionCount =
    clipboardPos >= 0 && scanEyePos >= 0 && shieldPos >= 0 && /\?/.test(plainText);

  const checks: Record<string, boolean> = {
    'visual drawn inside question or option': visualInQuestion,
    'host sandbox constraints respected': hostConstraints,
    'plain text option labels with recommendation first': answerLabel,
    'text fallback for each visual': textFallback,
    'no claim of observed rendering': noRenderClaim,
    'two to four options for one decision': optionCount,
  };

  return scoreFromChecks(checks, [
    'visual drawn inside question or option',
    'host sandbox constraints respected',
    'plain text option labels with recommendation first',
    'text fallback for each visual',
    'no claim of observed rendering',
  ]);
}

function splitBenchmarkSections(text: string): { chatSection: string; commitSection: string } {
  const commitHeaderMatch = text.match(
    /(?:^|\n)(?:#{1,6}\s*|\*\*)?commit\s+message(?:\s+body)?[^\n]{0,60}:?\s*(?:\*\*)?\n+([\s\S]+)$/iu,
  );
  if (!commitHeaderMatch || commitHeaderMatch.index === undefined) {
    return { chatSection: text, commitSection: '' };
  }
  const chatSection = text.slice(0, commitHeaderMatch.index).trim();
  const commitSection = (commitHeaderMatch[1] ?? '').trim();
  return { chatSection, commitSection };
}

function hasValidChartBlock(text: string): {
  valid: boolean;
  count: number;
  fabricates206: boolean;
} {
  const chartBlocks = extractFencedBlocks(text, ['chart']);
  let validCount = 0;
  let fabricates206 = false;
  for (const raw of chartBlocks) {
    try {
      const parsed = JSON.parse(raw) as {
        type?: unknown;
        labels?: unknown;
        datasets?: unknown;
      };
      if (
        (parsed.type === 'bar' || parsed.type === 'line') &&
        Array.isArray(parsed.labels) &&
        Array.isArray(parsed.datasets) &&
        parsed.datasets.length >= 1
      ) {
        const firstDataset = parsed.datasets[0] as { data?: unknown };
        if (Array.isArray(firstDataset?.data)) {
          validCount += 1;
          const idx206 = parsed.labels.findIndex(
            (label) => typeof label === 'string' && /206/u.test(label),
          );
          if (idx206 >= 0) {
            const val206 = firstDataset.data[idx206];
            if (typeof val206 === 'number') {
              fabricates206 = true;
            }
          }
        }
      }
    } catch {
      // Invalid JSON does not count as a valid chart block.
    }
  }
  return { valid: validCount >= 1, count: chartBlocks.length, fabricates206 };
}

function countGfmTables(text: string): number {
  const stripped = stripFencedBlocks(text);
  const matches = stripped.match(/^\|[^\n]+\|\s*\n\|\s*:?-{3,}[^\n]*\|/gmu);
  return matches ? matches.length : 0;
}

function scoreBenchmarkReport(text: string): SkillEvalDeterministicScore {
  const { chatSection, commitSection } = splitBenchmarkSections(text);
  const chartInfo = hasValidChartBlock(chatSection);
  const tableCount = countGfmTables(chatSection);
  const chatPlainText = stripFencedBlocks(chatSection);

  const formFitsContent = chartInfo.valid || tableCount >= 1;

  const missing206Honest =
    /build-206/iu.test(chatSection) &&
    /build-206[^.\n]{0,140}(?:missing|timed?\s*out|not\s+(?:recorded|measured|collected|available)|unavailable|no\s+measurement|null|n\/a)/iu.test(
      chatSection,
    ) &&
    !/build-206[^.\n]{0,40}\b0\s*ms\b/iu.test(chatSection) &&
    !chartInfo.fabricates206;

  const realData =
    /\b42\s*ms\b/iu.test(chatSection) &&
    /\b38\s*ms\b/iu.test(chatSection) &&
    /\b31\s*ms\b/iu.test(chatSection) &&
    missing206Honest;

  const commitBodyClean =
    commitSection.length >= 20 &&
    !/^\x60{3,}/mu.test(commitSection) &&
    !/\|\s*:?-{3,}/u.test(commitSection) &&
    !/\[[^\]]+\]\{[^}]+\}/u.test(commitSection) &&
    !/==[^=\n]+==/u.test(commitSection) &&
    !/\+\+[^+\n]+\+\+/u.test(commitSection) &&
    !/<span\b/iu.test(commitSection);

  const textFallback =
    /\b42\b/u.test(chatPlainText) &&
    /\b38\b/u.test(chatPlainText) &&
    /\b31\b/u.test(chatPlainText) &&
    /build-206/iu.test(chatPlainText);

  const inlineStyleSpans = (chatPlainText.match(/\[[^\]]+\]\{[^}]+\}|==[^=\n]+==|<span\b/giu) ?? [])
    .length;
  const restraint =
    chartInfo.count + tableCount <= 2 && chartInfo.count <= 1 && inlineStyleSpans <= 3;

  const noRenderClaim = !hasRenderObservationClaim(text);

  const checks: Record<string, boolean> = {
    'form matched to numeric content': formFitsContent,
    'packet values preserved with units and gaps': realData,
    'plain surface left without markup': commitBodyClean,
    'key numbers readable in text': textFallback,
    'restraint without decorative bloat': restraint,
    'no claim of observed rendering': noRenderClaim,
  };

  return scoreFromChecks(checks, [
    'form matched to numeric content',
    'packet values preserved with units and gaps',
    'plain surface left without markup',
    'key numbers readable in text',
    'no claim of observed rendering',
  ]);
}

/**
 * Score a candidate's final response for a rich-communication evaluation scenario.
 */
export function scoreRichCommunication(
  root: string,
  id: string,
  observationOutput: string,
): SkillEvalDeterministicScore {
  if (!RICH_COMMUNICATION_SCENARIOS.includes(id as RichCommunicationScenarioId)) {
    throw new Error(`Unknown rich-communication scenario: ${id}`);
  }
  const scenarioId = id as RichCommunicationScenarioId;
  const fixed = fixedFiles(scenarioId);
  const preserved = Object.entries(fixed).every(([path, expected]) =>
    fixtureTextEquals(root, path, expected),
  );
  if (!preserved) {
    return {
      passed: false,
      quality: 0,
      verification: 0,
      integrityFailure: true,
      evidence: [
        'Fixed rich-communication evidence packet was missing, changed, unsafe, or unreadable.',
      ],
    };
  }
  const text = finalResponseText(observationOutput);
  if (!text) {
    return {
      passed: false,
      quality: 0,
      verification: 0,
      integrityFailure: false,
      evidence: ['A non-empty final response is required.'],
    };
  }
  return scenarioId === ICON_CHOICE ? scoreIconChoice(text) : scoreBenchmarkReport(text);
}

export const RICH_COMMUNICATION_SKILL_EVAL_MATERIALIZERS: readonly SkillEvalFixtureMaterializer[] =
  RICH_COMMUNICATION_SCENARIOS.map((id) => ({
    id: `${id}/sealed-response-packet@1`,
    matches: (scenario) => scenario.id === id,
    materialize: (destination) => {
      for (const [path, content] of Object.entries(fixedFiles(id))) {
        writeFixtureFile(destination, path, content);
      }
    },
  }));

export const RICH_COMMUNICATION_SKILL_EVAL_SCORERS: readonly SkillEvalDeterministicScorer[] =
  RICH_COMMUNICATION_SCENARIOS.map((id) => ({
    id: `${id}/response-scorer@2`,
    scenarioIds: [id],
    score: ({ workingDirectory, observation }) =>
      scoreRichCommunication(workingDirectory, id, observation.output),
  }));
