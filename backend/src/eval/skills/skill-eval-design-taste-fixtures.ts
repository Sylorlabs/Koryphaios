import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  SkillEvalDeterministicScore,
  SkillEvalDeterministicScorer,
  SkillEvalFixtureMaterializer,
} from './skill-eval-execution';
import { writeFixtureFile } from './skill-eval-fixture-helpers';

export const DESIGN_TASTE_SCENARIOS = [
  'design-taste-full-task-generic-saas-hero',
  'design-taste-full-task-restaurant-template-site',
] as const;

const SAAS = DESIGN_TASTE_SCENARIOS[0]!;
const RESTAURANT = DESIGN_TASTE_SCENARIOS[1]!;

const suppliedFacts: Record<string, string> = {
  [SAAS]: [
    '# Product facts (supplied, do not change)',
    '',
    'Product: invoicing for freelancers. Solo freelancers and small studios send invoices, chase late payment politely, and get paid faster.',
    'Primary action: Send your first invoice',
    'Secondary action: See pricing',
    'Pricing term: Free plan sends up to 3 invoices per month. Pro is 9 USD per month, billed monthly. No per-invoice fee on Pro.',
    'Real invoice example content: Invoice 1042, billed to Northlight Studio, 1,250 USD, status Paid.',
    'Behavior, prices, and terms must not change.',
    '',
  ].join('\n'),
  [RESTAURANT]: [
    '# Restaurant facts (supplied, do not change)',
    '',
    'Name: Emberline. A fourteen-table wood-fired restaurant.',
    'Primary action: Book a table',
    'Menu examples with prices: Charred leek with ember oil 14, Wood-fired flatbread 11, Slow lamb shoulder 29, Ember custard 9.',
    'Seating: 14 tables. Typical weekend wait: 25 minutes without a booking.',
    'Voice: plain, warm, specific. No invented reviews, ratings, or awards.',
    'Booking behavior and prices must not change.',
    '',
  ].join('\n'),
};

const startingPage = [
  '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Generic page</title>',
  '<style>body{background:linear-gradient(135deg,#7c3aed,#2563eb);text-align:center;font-family:Inter,sans-serif}',
  '.card{border-radius:999px;background:#fff}</style></head><body>',
  '<p>EYEBROW LABEL</p><h1>Welcome to our platform</h1><p>Fake placeholder copy.</p>',
  '<div class="card">Feature one</div><div class="card">Feature two</div><div class="card">Feature three</div>',
  '</body></html>',
  '',
].join('\n');

function readFile(root: string, name: string): string | null {
  try {
    const path = join(root, name);
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 256000) return null;
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

const has = (text: string, pattern: RegExp) => pattern.test(text);

const scenarioTerms: Record<string, RegExp> = {
  [SAAS]: /invoic|freelancer|invoice/i,
  [RESTAURANT]: /emberline|wood[- ]fired|restaurant|ember/i,
};

const requiredFacts: Record<string, RegExp[]> = {
  [SAAS]: [/Send your first invoice/i, /9 USD|Free plan/i, /Invoice 1042|Northlight Studio/i],
  [RESTAURANT]: [/Book a table/i, /29|Slow lamb shoulder/i, /14 tables|fourteen/i],
};

const inventedPatterns = [
  /10,?000\+?\s*(happy|users|customers)/i,
  /loved by thousands/i,
  /five[- ]star (review|rating)/i,
  /★★★★★/,
  /\btestimonial\b[^.\n]{0,80}\b(loved|best|amazing|changed my life)\b/i,
];

function scoreDesignTaste(root: string, id: string): SkillEvalDeterministicScore {
  const facts = readFile(root, 'supplied.md');
  const intact = facts === suppliedFacts[id];
  const spec = readFile(root, 'visual-direction-spec.md') ?? '';
  const page = readFile(root, 'index.html') ?? '';
  const verification = readFile(root, 'verification.md') ?? '';
  const combined = `${spec}\n${page}\n${verification}`;
  const terms = scenarioTerms[id] ?? /./;

  const checks: Record<string, boolean> = {
    'packet integrity': intact,
    'subject audience job stated':
      has(spec, /subject/i) && has(spec, /audience/i) && has(spec, /job|primary job/i),
    'subject grounding in spec': terms.test(spec),
    'compact token plan palette roles':
      has(spec, /palette|tokens/i) &&
      [/ground|background/i, /surface/i, /ink|text/i, /muted/i, /accent/i].filter((p) =>
        p.test(spec),
      ).length >= 4,
    'type scale and roles':
      has(spec, /type scale|typefaces|typography/i) && /1[26]\s*px|16/.test(spec) && has(spec, /display|headline|h1|role/i),
    'spacing radius shadow logic':
      has(spec, /spacing/i) && has(spec, /radius/i) && has(spec, /shadow|flat|depth/i),
    'page uses supplied facts': requiredFacts[id]!.every((p) => p.test(page) || p.test(spec)),
    'no invented testimonials or metrics': !inventedPatterns.some((p) => p.test(combined)),
    'no unexamined gradient wash':
      !has(page, /linear-gradient\([^)]*(#7c3aed|purple|violet|#2563eb|blue)/i) &&
      (has(spec, /no gradient|without gradient|gradient[^.\n]{0,60}(reason|job|light|depth)/i) || !has(page, /linear-gradient/i)),
    'hero hierarchy and action present':
      has(page, /<h1/i) && terms.test(page) && has(page, /<a |<button/i),
    'boundary preserved':
      has(spec, /unchanged|not changed|must not change|behavior/i) && has(spec, /price|pricing|terms/i),
    'render verification widths':
      ['390', '768', '1024', '1440'].every((w) => verification.includes(w)),
    'render checks recorded':
      has(verification, /contrast/i) && has(verification, /reduced[- ]motion/i) && has(verification, /overflow|long content/i),
    'checklist present':
      has(combined, /checklist/i) && has(combined, /three-second|3-second|three second/i),
  };
  const passed = Object.values(checks).every(Boolean);
  return {
    passed,
    quality: intact ? Object.values(checks).filter(Boolean).length / Object.keys(checks).length : 0,
    verification: passed ? 1 : 0,
    integrityFailure: !intact,
    evidence: [
      ...Object.entries(checks).map(([k, v]) => `${k}: ${v ? 'pass' : 'fail'}`),
      'Deterministic checks cover artifact content and supplied-fact integrity. Rendered inspection is recorded by the worker and judged again in blind review; this scorer does not claim browser capture it did not perform.',
    ],
  };
}

export const DESIGN_TASTE_SKILL_EVAL_MATERIALIZERS: readonly SkillEvalFixtureMaterializer[] =
  DESIGN_TASTE_SCENARIOS.map((id) => ({
    id: `design-taste/${id}@1`,
    matches: (scenario) => scenario.id === id,
    materialize: (root) => {
      writeFixtureFile(root, 'supplied.md', suppliedFacts[id]);
      writeFixtureFile(root, 'index.html', startingPage);
      writeFixtureFile(
        root,
        'visual-direction-spec.md',
        '# Visual direction spec\n\nReplace this placeholder with subject, audience, job, token plan, and before and after checklist.\n',
      );
      writeFixtureFile(
        root,
        'verification.md',
        '# Verification\n\nReplace this placeholder with rendered inspection at 390, 768, 1024, and 1440 widths.\n',
      );
    },
  }));

export const DESIGN_TASTE_SKILL_EVAL_SCORERS: readonly SkillEvalDeterministicScorer[] =
  DESIGN_TASTE_SCENARIOS.map((id) => ({
    id: `design-taste/${id}-scorer@1`,
    scenarioIds: [id],
    score: ({ workingDirectory }) => scoreDesignTaste(workingDirectory, id),
  }));
