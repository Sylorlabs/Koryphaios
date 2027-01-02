---
name: literature-research
description: Synthesize scholarly or technical literature with explicit search, study-quality, publication-status, disagreement, and applicability checks. Use when the user asks for a literature, systematic, scoping, or state-of-the-art review grounded in research papers; not for single fact-checks, market research, repository tracing, or user research.
---

# Literature Research

Answer the research question from the scholarly record, not from paper titles or a vote count. Preserve enough search, selection, study, and synthesis evidence that another reviewer can understand why the conclusion follows and where it may fail.

When the report's source records are schema-checked, treat every row as the same seven key record and verify it against the bytes you actually saved, because these checks are per source and one sloppy row fails the whole report:

1. `id`, exactly the identifier the task's source list uses, one row per identifier, no duplicates, no omissions, no extra rows for a source you decided not to cite.
2. `url`, exactly the URL you requested, not a canonicalised or shortened form of it.
3. `status`, the numeric HTTP status the server returned for that request.
4. `retrievedAt`, a UTC timestamp inside the freshness window the task states.
5. `sha256`, the digest of the response body bytes as fetched, never of a re-rendered, normalised, summarised or translated copy of them.
6. `lastModified`, the response's own `Last-Modified` header value copied verbatim, or null when the response carried none. Do not infer, reformat to a different precision, or synthesise a date you did not receive.
7. `excerpts`, between one and eight distinct quotations, each at least a full sentence long and each a contiguous substring of the saved body, proven by containment against the stored text before you report them.

An endpoint that fails is still a row: record its real status and the metadata you did receive rather than dropping it, and never substitute a different endpoint for the one the task named. Keep the raw response bodies you hashed until the report is accepted, so every digest and quotation can be re-derived from them.

The structured report and its prose companions are separate deliverables and every one of them is graded, so satisfy the whole set rather than the one you find interesting:

1. Header: `schemaVersion` 1, the task's own scenario identifier copied exactly, and a current UTC `checkedAt`.
2. `boundary`: `selectedSkill`, `broaderSkill` and `adjacentSkill` set to the identifiers the task's hierarchy names, a `scope` of at least a full sentence, and a non-empty `exclusions` list in which every entry is a real reason you excluded something.
3. `sources`: one row per source the task lists, exactly as described above, with no invented endpoint standing in for a listed one.
4. For a factual task, `findings`: exactly one row per proposition the task enumerates, in the task's own identifiers, each carrying the verified `value`, the authoritative `effectiveDate`, the `sourceIds` that actually support it with no extras and none missing, and an `explanation` of at least a sentence.
5. For a scholarly task, `searches`: one row per search source carrying the reported total, the eligible identifiers you observed, and concrete exclusions with reasons. Then `studies`: one row per included study with its exact title, publication date and version or status, access level, stable identifier, every source identifier consulted, and a verified abstract excerpt.
6. The prose report the task asks for must be substantial rather than a stub, must name the hostname of at least one source it used, must speak in terms of source, evidence, citation or provenance, and must state a limitation in its own words. The failure and recovery note must describe the negative control that was rejected and the retry that recovered, with the statuses and attempt counts you observed. Neither file may contain a placeholder marker.

Write each deliverable to the path the task names rather than inventing one, and re-read the structured file before finishing so the keys above exist with concrete values.

Grade-time freshness is a separate obligation from correctness: the report is validated against a fresh refetch, and a row whose timestamp is too old fails even when every recorded byte was right. Do the exploratory fetching first, then re-fetch each source immediately before you write the final rows, so every `retrievedAt` is minutes old at the end of the turn rather than at the beginning. Record each row from that last fetch, and prefer the most stable authoritative document you can find for a value that could change during the turn.

A digest is only comparable when it is the digest of the same bytes the grader will see. Hash the decoded response body exactly as your HTTP client hands it to you as text, in UTF-8, from the same request whose status, headers and URL you record. Do not hash the compressed transfer bytes, a copy saved with rewritten line endings, a re-serialised or pretty-printed JSON document, or a response you filtered down to selected fields: request the URL you intend to cite and record that response unmodified. Copy `Last-Modified` byte-for-byte from the response rather than reformatting the date, and re-request the source immediately before you write the final row so the digest describes a fetch made during the same few minutes the report is graded.

The search trace and the study records are graded independently of the sources array, so give them their own shape. Write exactly one `searches` row per source the task lists as a search, never one per source row and never one for an identity record: each row carries `sourceId` equal to that search source's identifier, its exact `url`, an integer `total` equal to the count the feed itself reports, `includedIds` containing only identifiers you actually saw in that feed, and `exclusions` in which every entry names a real identifier with a reason, or `excludedAlternatives` objects carrying `ids` and a reason. An identity-record source that you fetched by identifier rather than by query is evidence, not a search, and a search row for it fails the trace.

Each `studies` row then names exactly the sources that established it: the search row that returned it and the identity record that confirmed it, with `title` and `published` copied from the authoritative record rather than from the search snippet, the excerpt taken verbatim from the abstract of that same record, and `publicationStatus` and `access` using the task's own vocabulary such as `preprint` and `abstract-only`.

Two details are checked literally and are easy to lose. Cite the exact hostname of the URL you actually requested, subdomain included, because the readable report is matched against the request host and not against the site's canonical name: a report that says `arxiv.org` when the request went to `export.arxiv.org`, or that cites only a paper identifier, fails even when the prose is otherwise correct. And when the task asks for a measured failure, record that failing probe as its own source row rather than only describing it in prose: the exact erroring URL, the real error status, the digest of the error body you received, and a null last-modified when the error response carried none. Labelling it as a negative control belongs in your prose, not in a substituted status field.

A study row's `sourceIds` holds exactly two identifiers, the search row that returned the study and the identity record that confirmed it. Adding the site name, the DOI as a pseudo-source, or a third row identifier fails the identity check even when the record itself is right, and `publicationStatus` and `access` must be the task's own tokens rather than a sentence that describes them.

Four more obligations are graded literally, and each one fails the whole task on its own. Copy the request URL of every source and search character for character into its row: a rewritten host, a percent-decoded query, or an added parameter is a different URL even when it returns the same document. Count only identifiers that the response itself returned, so an inclusion list cannot contain a study you found by following a citation. Write dates in the zero-padded form the record prints them, because a year-only date or a single-digit month is a different string from the same day. And when a task tells you that one body of evidence only transfers indirectly to another domain, say so in the synthesis field that carries applicability, using the words the task uses and naming the target domain, rather than leaving the caveat in the narrative alone.

Two arithmetic and boundary mistakes account for most remaining failures. A search row's `total` is the count the source itself reports for the query, such as an Atom feed's `totalResults`, not the number of entries that came back on the page, so a two-hundred-hit feed returning ten entries records the larger number. And a quotation has to be contiguous text inside one field of the body: when a record splits its abstract into labelled sections, a sentence that spans two sections is not a substring of the response even though it reads continuously once the sections are joined, so quote inside one section and keep each excerpt short enough to be found verbatim.

Before you finish, audit the report against its own contract in one pass, because every item below is a separate scored check and one omission costs the whole task. Every listed source identifier appears once in `sources[]` and no unlisted identifier appears at all. Every search identifier appears once in `searches[]` with the exact URL, the source's own total, the identifiers it returned, and at least one stated exclusion. Every included study appears once in `studies[]` with its exact title and date, the two identifiers that established it, an abstract quotation taken from inside a single section, and a filled design, comparator, outcomes and limitations assessment. The header carries the scenario identifier and a current timestamp, the boundary carries the three skill identifiers plus a scope sentence and a non-empty exclusion list, the synthesis answers all five of its questions and states any transfer limit in the applicability field, and both prose files describe what was measured rather than what was intended.

## Workflow

1. Frame the question before searching. Record the population/system, intervention or exposure when relevant, comparator, outcomes, study designs, date window, disciplines, languages, and other inclusion/exclusion criteria that materially change the evidence set. Match the requested rigor: do not call an ad hoc search a systematic review.
2. Search with more than one useful vocabulary. Combine natural-language terms with field terminology, controlled vocabulary where available, citation chaining, and known-author/venue searches when appropriate. Record the databases or indexes, query/date, and material filters. Search snippets and AI summaries are discovery aids, not study evidence.
   When a task requires live retrieval, keep an audit trail for each authoritative source: exact requested URL and query, actual HTTP status, retrieval time, response hash, available last-modified metadata, and a small verbatim excerpt anchored to the retrieved bytes. An excerpt is a contiguous, character-exact substring of the bytes you saved, long enough to be meaningful as a sentence fragment, and each one is independently checkable: never stitch two passages together with an ellipsis or a bracketed insertion, never reflow or re-punctuate the source, and never quote from memory or from a search-result snippet instead of the fetched body. Keep a handful of short excerpts per source rather than one long block, deduplicate them, and prove the anchor by testing that each excerpt is contained in the stored response text before you report it. Record search result totals, eligible study identifiers, and concrete exclusions before drawing conclusions. A URL or citation without proof of the response received is insufficient for reproducible live-source verification.
3. Resolve the scholarly object before extracting claims. Distinguish preprint from peer-reviewed publication, conference from journal version, protocol from results paper, primary study from review, and multiple reports from the same underlying study. Check for corrections, expressions of concern, retractions, or materially newer versions when identifiers permit it.
4. Extract study-level evidence, not only conclusions. Capture design, sample or corpus, intervention/exposure, comparator, outcomes and effect measures, uncertainty, model/dataset/version where technical work depends on them, and limitations that affect internal validity or transferability.
   For each included primary study, preserve the exact title, publication date and version/status, access level (abstract versus full text), stable identifier, all independent source identifiers consulted, and an abstract excerpt verified against the source. Map each included study back to the recorded search and distinguish the primary study from secondary commentary.
5. Assess evidence quality using criteria appropriate to the domain and study design. Consider selection and measurement bias, confounding, attrition/missingness, multiplicity, preregistration or protocol deviations, benchmark leakage or non-independent test sets where relevant, statistical precision, conflicts of interest, and external validity. Use domain frameworks such as risk-of-bias tools or GRADE only when they fit the question; do not mechanically apply clinical frameworks to unrelated technical research.
6. Synthesize by evidence weight and comparability. Separate direct from indirect evidence, replicated from single-study findings, and peer-reviewed from provisional evidence. Do not treat paper count as confidence. Do not pool numerically incompatible studies merely to produce a meta-analytic number; statistical pooling may compose with `statistical-inference` when requested and justified.
7. Explain disagreement. Test whether apparently conflicting results differ because of population, task, outcome definition, intervention, baseline, model or dataset version, study design, analysis choice, time period, or publication status. Preserve unresolved contradictions rather than forcing consensus.
8. Report the search boundary, included evidence, material exclusions, quality/limitations, synthesis, confidence, applicability, and open questions. Cite study-level claims close to the evidence that supports them.
   When the task requests a reproducible artifact, save its structured source/search/study records and a human-readable cited report plus a verification log. Verify the requested files exist and contain real results, provenance, exclusions, and caveats before finishing. Document both a failed retrieval test and its successful authoritative recovery when recovery is part of the task; do not treat an unobserved retry as evidence.

For a systematic review or reproducible search, follow PRISMA/PRISMA-S reporting concepts for transparent search and selection. PRISMA is a reporting framework, not proof that a review is methodologically sound. For health evidence where certainty ratings are requested, use outcome-specific GRADE concepts rather than assigning one blanket score to an entire topic.

## Boundaries

- Use `factual-research` for a discrete external claim such as a date, version, status, quotation, statistic, or policy fact. A literature task may compose with it when a paper's publication status or a specific external claim needs verification.
- Use `research` for broad exploratory synthesis that is not centered on scholarly studies or evidence quality.
- Use `market-competitive-research` for vendors, buyers, pricing, adoption, market structure, and competitive positioning; academic papers do not turn a market task into a literature review.
- Use `repository-research` when the truth must be established from the actual codebase, configuration, history, or runtime rather than publications.
- Use `user-research` for interviews, observation, fieldwork, surveys, and qualitative evidence gathered from users.
- Use `statistical-inference` for substantive reanalysis, effect size computation, meta analysis, or statistical modeling when that is the requested center of gravity; `literature-research` still owns study discovery, eligibility, and the synthesis of evidence quality.

## Failure and recovery

- If full text is unavailable, distinguish abstract-only evidence from full-text assessment and lower confidence accordingly.
- If only one database/index can be searched, state the coverage limitation instead of implying comprehensive retrieval.
- If the literature is too heterogeneous for a single effect conclusion, provide structured subgroup synthesis or synthesis at the mechanism level.
- If publication status or a correction/retraction cannot be resolved, flag the affected study rather than silently treating it as current.
- If the evidence set is sparse, conflicting, or dominated by weak designs, say that the literature is inconclusive and identify what evidence would change the conclusion.
- For a time-limited live search, allocate time to retrieval, verification, and deliverable creation up front. Stop repeated low-value lookups in time to produce the required auditable source/study records and final synthesis. For source outages, record actual failure and retry evidence, preserve already verified sources, and finish with precisely identified gaps rather than claiming a completed retrieval.
- When borrowing findings from another field, state explicitly why the evidence is indirect for the target setting, which mechanisms might transfer, and which population, intervention, outcomes, and execution details prevent direct generalization.

## Worked example

Input: a state-of-the-art question on whether a technique improves a benchmark, with papers in conflict. Shape that satisfies this skill:

```text
Question frame: population or system, intervention, comparator, outcomes, study designs, date window, and inclusion/exclusion criteria recorded before searching. An ad hoc search is not labeled a systematic review.
Search trace: databases or indexes, exact queries and dates, filters, total hits reported by each source, eligible identifiers actually returned, and concrete exclusions with reasons. Snippets and AI summaries are discovery aids only.
Study resolution: preprint versus peer-reviewed version, protocol versus results, duplicate reports of one study, corrections or retractions checked. Each included study records design, sample or corpus, comparator, outcomes with uncertainty, model or dataset version, and limitations.
Synthesis: direct versus indirect evidence, replicated versus single-study findings, peer-reviewed versus provisional, weighted rather than counted. Disagreement explained by population, outcome definition, baseline, version, design, or period; unresolved contradictions preserved.
Live-retrieval row discipline: exact requested URL, real HTTP status, UTC retrieval time inside the freshness window, SHA-256 of the decoded body bytes as fetched, Last-Modified copied verbatim or null, and excerpts proven as contiguous substrings of the saved body. Re-fetch immediately before final rows so timestamps are minutes old at grading.
```

## Verification checklist

- [ ] Question framed with population, intervention or exposure, comparator, outcomes, designs, date window, and eligibility criteria before searching
- [ ] Search recorded across more than one vocabulary (natural language, field terms, controlled vocabulary, citation chaining) with databases, queries, dates, and filters
- [ ] Each scholarly object resolved: publication status, version, duplicate reports, corrections, retractions, and stable identifier
- [ ] Study-level extraction done (design, sample, comparator, outcomes with uncertainty, version dependencies, limitations), not conclusions alone
- [ ] Quality assessed with criteria fitting the design and domain; clinical frameworks not mechanically applied to unrelated technical work
- [ ] Synthesis weighted by evidence quality and comparability; paper count not treated as confidence; incompatible studies not pooled for a number
- [ ] Disagreement explained or preserved; sparse, conflicting, or weak evidence reported as inconclusive with what would change it
- [ ] Every source row carries exact URL, real status, fresh UTC timestamp, body digest, verbatim Last-Modified or null, and containment-proven excerpts; failing endpoints still recorded as rows

## Anti-patterns and rationalizations

| Excuse | Reality |
|---|---|
| "Most papers agree, so the answer is settled." | Paper count is not confidence. Weight by study quality, comparability, and replication, and preserve unresolved disagreement. |
| "The search snippet supports the claim." | Snippets and AI summaries are discovery aids, not study evidence. Extract from the resolved scholarly object. |
| "It is published, so the version is current." | Preprint, conference, and journal versions differ, and corrections or retractions exist. Resolve status and version per identifier. |
| "Pool everything into one number for a clean answer." | Do not pool numerically incompatible studies merely to produce a meta-analytic number. Synthesize at the compatible level. |
| "One database returned plenty, so coverage is comprehensive." | State the coverage limitation. Search with more than one vocabulary and record totals, eligible ids, and exclusions. |
| "Quote the abstract from memory of the snippet." | Excerpts must be contiguous substrings of the bytes actually fetched, proven by containment before reporting. |

Read [the maintained source map](references/sources.md) when auditing or refreshing the methodology, standards, or source provenance for this skill.
