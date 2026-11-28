/**
 * Markdown digest generator, incremental re-sync merger, batch folder compiler, and BibTeX/YAML metadata formatter.
 * Pure TypeScript, deterministic, zero I/O.
 */

import type { ParsedPdfDocument, PdfAnnotation, PdfAnnotationSubtype, PdfDocumentMetadata } from './pdf-parser';

export type HighlightColorName = 'Yellow' | 'Green' | 'Blue' | 'Pink' | 'Purple' | 'Orange' | 'Red' | 'Gray';

export type BatchGroupBy = 'color' | 'topic' | 'author' | 'file';

export interface ColorBadgeInfo {
	name: HighlightColorName;
	hex: string;
}

export interface DigestFormatOptions {
	includeStickyNotes: boolean;
	showColorBadges: boolean;
	/** Optional color filter when exporting from the workbench. */
	colorFilter?: HighlightColorName | 'All';
	/** Optional annotation subtype filter when exporting from the workbench. */
	typeFilter?: PdfAnnotationSubtype | 'All';
	/** Pro: custom Obsidian callout type (default: quote). */
	calloutType?: string;
	/** Pro: custom template with {{quote}}, {{page}}, {{link}}, {{color}}, {{type}}, {{author}}, {{date}}, {{file}}. */
	customTemplate?: string;
	/** Pro: include full PDF /Info metadata in YAML frontmatter and append a BibTeX block. */
	includeBibtex?: boolean;
	/** Whether Pro formatting features are active. */
	isPro?: boolean;
	/** Fixed ISO timestamp override for deterministic tests. */
	nowIso?: string;
}

export interface ResyncResult {
	markdown: string;
	updatedCount: number;
	addedCount: number;
	preservedComments: number;
}

export const DEFAULT_ANNOTATION_TEMPLATE =
	'> [!{{callout}}] Page {{page}}{{color_badge}} · {{type}} — {{link}}\n{{quote_lines}}';

const EMPTY_DIGEST_PLACEHOLDER = '_No embedded highlights, underlines, or notes were found in this PDF._';

const COLOR_SWATCHES: readonly { name: HighlightColorName; hex: string; rgb: [number, number, number] }[] = [
	{ name: 'Yellow', hex: '#f5c518', rgb: [1.0, 0.92, 0.23] },
	{ name: 'Orange', hex: '#f08c2b', rgb: [0.98, 0.56, 0.16] },
	{ name: 'Red', hex: '#e04f4f', rgb: [0.9, 0.22, 0.22] },
	{ name: 'Pink', hex: '#e364a8', rgb: [0.95, 0.45, 0.72] },
	{ name: 'Purple', hex: '#8b5cf6', rgb: [0.58, 0.36, 0.92] },
	{ name: 'Blue', hex: '#3b82f6', rgb: [0.22, 0.52, 0.96] },
	{ name: 'Green', hex: '#22c55e', rgb: [0.2, 0.8, 0.35] },
	{ name: 'Gray', hex: '#94a3b8', rgb: [0.58, 0.62, 0.68] },
];

/** Classifies a normalized RGB triple into a deterministic named color badge. */
export function classifyColor(rgb: [number, number, number] | null): ColorBadgeInfo {
	if (!rgb) {
		return { name: 'Yellow', hex: '#f5c518' };
	}
	const [r, g, b] = rgb;
	const max = Math.max(r, g, b);
	const min = Math.min(r, g, b);
	if (max - min < 0.12) {
		return { name: 'Gray', hex: '#94a3b8' };
	}

	let best = COLOR_SWATCHES[0]!;
	let bestDist = Infinity;
	for (const sw of COLOR_SWATCHES) {
		if (sw.name === 'Gray') continue;
		const dr = r - sw.rgb[0];
		const dg = g - sw.rgb[1];
		const db = b - sw.rgb[2];
		const dist = dr * dr + dg * dg + db * db;
		if (dist < bestDist) {
			bestDist = dist;
			best = sw;
		}
	}
	return { name: best.name, hex: best.hex };
}

/** Human-readable sentence-case label for a PDF annotation subtype. */
export function subtypeLabel(subtype: PdfAnnotationSubtype): string {
	switch (subtype) {
		case 'Highlight':
			return 'Highlight';
		case 'Underline':
			return 'Underline';
		case 'Squiggly':
			return 'Squiggly';
		case 'StrikeOut':
			return 'Strikeout';
		case 'Text':
			return 'Sticky note';
		case 'FreeText':
			return 'Free text';
	}
}

/** Extracts the base filename without extension from a vault path. */
export function basenameWithoutExt(filePath: string): string {
	const norm = filePath.replace(/\\/g, '/');
	const slash = norm.lastIndexOf('/');
	const file = slash === -1 ? norm : norm.slice(slash + 1);
	return file.replace(/\.pdf$/i, '');
}

/** Builds a deep Obsidian page backlink `[[Path/File.pdf#page=N]]`. */
export function buildPageBacklink(filePath: string, page: number): string {
	const cleanPath = filePath.replace(/\\/g, '/').replace(/^\/+/, '');
	return `[[${cleanPath}#page=${page}]]`;
}

/** Filters annotations according to sticky-note, color, and subtype preferences. */
export function filterAnnotations(
	annotations: readonly PdfAnnotation[],
	includeStickyNotes: boolean,
	colorFilter: HighlightColorName | 'All' = 'All',
	typeFilter: PdfAnnotationSubtype | 'All' = 'All',
): PdfAnnotation[] {
	return annotations.filter((a) => {
		if (!includeStickyNotes && (a.subtype === 'Text' || a.subtype === 'FreeText')) return false;
		if (colorFilter !== 'All' && classifyColor(a.colorRgb).name !== colorFilter) return false;
		if (typeFilter !== 'All' && a.subtype !== typeFilter) return false;
		return true;
	});
}

/** Generates a deterministic BibTeX citation key (e.g. `lovelace2026neural`). */
export function generateCitekey(metadata: PdfDocumentMetadata, filePath: string): string {
	const authorPart = (() => {
		const cleaned = metadata.author.trim();
		if (!cleaned) return '';
		const firstAuthor = cleaned.split(/\s+and\s+|;/i)[0]?.trim() ?? '';
		if (firstAuthor.includes(',')) {
			return firstAuthor.split(',')[0]!.trim();
		}
		const words = firstAuthor.split(/\s+/).filter(Boolean);
		return words[words.length - 1] ?? '';
	})()
		.toLowerCase()
		.replace(/[^a-z0-9]/g, '');

	const yearPart = /^\d{4}$/.test(metadata.year) ? metadata.year : 'nd';

	const titleSource = metadata.title.trim() || basenameWithoutExt(filePath);
	const titleWords = titleSource
		.toLowerCase()
		.replace(/[^a-z0-9\s]/g, ' ')
		.split(/\s+/)
		.filter((w) => w.length > 0 && !['the', 'a', 'an', 'of', 'on', 'in', 'for', 'to'].includes(w));
	const titlePart = titleWords[0] ?? 'ref';

	return `${authorPart || 'anon'}${yearPart}${titlePart}`;
}

function escapeYamlString(value: string): string {
	return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r\n|\r|\n/g, ' ')}"`;
}

function escapeBibtexValue(value: string): string {
	return value.replace(/[{}]/g, '').replace(/\r\n|\r|\n/g, ' ').trim();
}

function escapeTableCell(value: string): string {
	return value.replace(/\|/g, '\\|').replace(/\r\n|\r|\n/g, ' ').trim();
}

/** Builds a BibTeX `@article` block from PDF metadata. */
export function buildBibtexBlock(metadata: PdfDocumentMetadata, filePath: string): string {
	const citekey = generateCitekey(metadata, filePath);
	const title = escapeBibtexValue(metadata.title || basenameWithoutExt(filePath));
	const author = escapeBibtexValue(metadata.author || 'Unknown');
	const year = /^\d{4}$/.test(metadata.year) ? metadata.year : 'n.d.';
	const lines: string[] = [
		'```bibtex',
		`@article{${citekey},`,
		`  title = {${title}},`,
		`  author = {${author}},`,
		`  year = {${year}},`,
	];
	if (metadata.subject) {
		lines.push(`  note = {${escapeBibtexValue(metadata.subject)}},`);
	}
	if (metadata.keywords.length > 0) {
		lines.push(`  keywords = {${escapeBibtexValue(metadata.keywords.join(', '))}},`);
	}
	lines.push('}', '```');
	return lines.join('\n');
}

/** Formats a single annotation block wrapped in stable `phd:start` / `phd:end` HTML comment markers. */
export function renderAnnotationBlock(
	annotation: PdfAnnotation,
	filePath: string,
	options: DigestFormatOptions,
): string {
	const color = classifyColor(annotation.colorRgb);
	const type = subtypeLabel(annotation.subtype);
	const link = buildPageBacklink(filePath, annotation.page);
	const callout =
		(options.isPro && options.calloutType ? options.calloutType : 'quote')
			.toLowerCase()
			.replace(/[^a-z0-9_-]/g, '') || 'quote';
	const colorBadge = options.showColorBadges ? ` · ${color.name}` : '';
	const normalizedQuote = annotation.text.replace(/\r\n|\r/g, '\n');
	const quoteLines = normalizedQuote
		.split('\n')
		.map((line) => `> ${line}`)
		.join('\n');

	let rendered: string;
	if (options.isPro && options.customTemplate && options.customTemplate.trim().length > 0) {
		const tokens: Record<string, string> = {
			callout,
			page: String(annotation.page),
			link,
			color: color.name,
			color_badge: colorBadge,
			type,
			author: annotation.author || 'Unknown',
			date: annotation.date || '',
			file: basenameWithoutExt(filePath),
			quote_lines: quoteLines,
			quote: normalizedQuote,
		};
		// Single-pass token replacement prevents $ substitution corruption (e.g. LaTeX $$E=mc^2$$) and secondary interpolation
		const normalizedTemplate = options.customTemplate.replace(/\\n/g, '\n');
		rendered = normalizedTemplate.replace(
			/\{\{(callout|page|link|color|color_badge|type|author|date|file|quote_lines|quote)\}\}/g,
			(_match, key: string) => tokens[key] ?? '',
		);
	} else {
		const metaSuffix: string[] = [];
		if (annotation.author) metaSuffix.push(annotation.author);
		if (annotation.date) metaSuffix.push(annotation.date);
		const footer = metaSuffix.length > 0 ? `\n> — *${metaSuffix.join(' · ')}*` : '';
		rendered = `> [!${callout}] Page ${annotation.page}${colorBadge} · ${type} — ${link}\n${quoteLines}${footer}`;
	}

	return [
		`<!-- phd:start id="${annotation.id}" -->`,
		rendered.trimEnd(),
		`<!-- phd:end id="${annotation.id}" -->`,
	].join('\n');
}

/** Builds a complete single-PDF Markdown digest note. */
export function buildSingleDigest(doc: ParsedPdfDocument, options: DigestFormatOptions): string {
	const filtered = filterAnnotations(
		doc.annotations,
		options.includeStickyNotes,
		options.colorFilter ?? 'All',
		options.typeFilter ?? 'All',
	);
	const nowIso = options.nowIso ?? new Date().toISOString().slice(0, 10);
	const cleanPath = doc.filePath.replace(/\\/g, '/').replace(/^\/+/, '');
	const title = doc.metadata.title || basenameWithoutExt(cleanPath);

	const fmLines: string[] = [
		'---',
		`source: ${escapeYamlString(`[[${cleanPath}]]`)}`,
		`source_path: ${escapeYamlString(cleanPath)}`,
		`extracted_at: ${nowIso}`,
		`annotation_count: ${filtered.length}`,
	];

	if (options.isPro && options.includeBibtex) {
		const citekey = generateCitekey(doc.metadata, cleanPath);
		fmLines.push(`citekey: ${citekey}`);
		fmLines.push(`title: ${escapeYamlString(title)}`);
		if (doc.metadata.author) fmLines.push(`author: ${escapeYamlString(doc.metadata.author)}`);
		if (doc.metadata.year) fmLines.push(`year: ${doc.metadata.year}`);
		if (doc.metadata.subject) fmLines.push(`subject: ${escapeYamlString(doc.metadata.subject)}`);
		if (doc.metadata.keywords.length > 0) {
			fmLines.push(`keywords: [${doc.metadata.keywords.map((k) => escapeYamlString(k)).join(', ')}]`);
		}
	}

	fmLines.push('---');

	const sections: string[] = [
		fmLines.join('\n'),
		'',
		`# ${title} — Highlight Digest`,
		'',
		`Source: [[${cleanPath}]] (${filtered.length} ${filtered.length === 1 ? 'annotation' : 'annotations'} across ${doc.pageCount} ${doc.pageCount === 1 ? 'page' : 'pages'})`,
		'',
	];

	if (filtered.length === 0) {
		sections.push(EMPTY_DIGEST_PLACEHOLDER, '');
	} else {
		for (const annot of filtered) {
			sections.push(renderAnnotationBlock(annot, cleanPath, options), '');
		}
	}

	if (options.isPro && options.includeBibtex) {
		sections.push('## BibTeX', '', buildBibtexBlock(doc.metadata, cleanPath), '');
	}

	return `${sections.join('\n').trimEnd()}\n`;
}

/**
 * Extracts all candidate source PDF paths from a digest note's YAML frontmatter.
 * Prefers the Obsidian-maintained `source: "[[...]]"` wikilink first (which Obsidian auto-updates
 * when a PDF is moved or renamed), then falls back to `source_path:`.
 */
export function extractSourcePdfCandidates(markdown: string): string[] {
	const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---/.exec(markdown);
	if (!fmMatch) return [];
	const fm = fmMatch[1]!;
	const candidates: string[] = [];

	const linkLine = /^source:\s*(.+)$/m.exec(fm);
	if (linkLine && linkLine[1]) {
		const wikiMatch = /\[\[([^\]|#]+)(?:#[^\]]+)?(?:\|[^\]]+)?\]\]/.exec(linkLine[1]);
		if (wikiMatch && wikiMatch[1]) {
			const clean = wikiMatch[1].trim();
			if (clean) candidates.push(clean);
		}
	}

	const pathLine = /^source_path:\s*(.+)$/m.exec(fm);
	if (pathLine && pathLine[1]) {
		const raw = pathLine[1].trim();
		let parsed = raw;
		if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) {
			parsed = raw.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\').trim();
		} else if (raw.startsWith("'") && raw.endsWith("'") && raw.length >= 2) {
			parsed = raw.slice(1, -1).replace(/''/g, "'").trim();
		}
		if (parsed && !candidates.includes(parsed)) {
			candidates.push(parsed);
		}
	}

	return candidates;
}

/**
 * Extracts the primary source PDF path from a digest note's YAML frontmatter.
 */
export function extractSourcePdfPath(markdown: string): string | null {
	const candidates = extractSourcePdfCandidates(markdown);
	return candidates[0] ?? null;
}

/**
 * Incrementally re-syncs an existing digest Markdown note with newly extracted PDF annotations.
 * Updates matched `<!-- phd:start id="..." --> ... <!-- phd:end id="..." -->` blocks in place,
 * preserves all user commentary notes written below each block, and appends new annotations.
 */
export function mergeDigestResync(
	existingMarkdown: string,
	doc: ParsedPdfDocument,
	options: DigestFormatOptions,
): ResyncResult {
	const filtered = filterAnnotations(
		doc.annotations,
		options.includeStickyNotes,
		options.colorFilter ?? 'All',
		options.typeFilter ?? 'All',
	);
	const nowIso = options.nowIso ?? new Date().toISOString().slice(0, 10);
	const cleanPath = doc.filePath.replace(/\\/g, '/').replace(/^\/+/, '');
	const markerPattern = /<!-- phd:start id="([^"]+)" -->[\s\S]*?<!-- phd:end id="\1" -->/g;

	const existingIds = new Set<string>();
	const annotById = new Map<string, PdfAnnotation>();
	for (const a of filtered) {
		annotById.set(a.id, a);
	}

	let updatedCount = 0;
	let preservedComments = 0;

	interface MatchSpan {
		id: string;
		start: number;
		end: number;
	}
	const spans: MatchSpan[] = [];
	let m: RegExpExecArray | null = markerPattern.exec(existingMarkdown);
	while (m !== null) {
		spans.push({ id: m[1]!, start: m.index, end: m.index + m[0].length });
		existingIds.add(m[1]!);
		m = markerPattern.exec(existingMarkdown);
	}

	const updateHeaderMetadata = (md: string): string => {
		let next = md
			.replace(/^(source_path:\s*).+$/m, `$1${escapeYamlString(cleanPath)}`)
			.replace(/^(annotation_count:\s*)\d+/m, `$1${filtered.length}`)
			.replace(/^(extracted_at:\s*)\S+/m, `$1${nowIso}`)
			.replace(
				/^(Source:\s*\[\[[^\]]+\]\]\s*\()\d+\s+annotations?(\s+across\s+\d+\s+pages?\))/m,
				`$1${filtered.length} ${filtered.length === 1 ? 'annotation' : 'annotations'}$2`,
			);
		if (filtered.length > 0) {
			next = next.replace(`${EMPTY_DIGEST_PLACEHOLDER}\n\n`, '').replace(`${EMPTY_DIGEST_PLACEHOLDER}\n`, '');
		}
		return next;
	};

	if (spans.length === 0) {
		const appended = filtered.map((a) => renderAnnotationBlock(a, cleanPath, options)).join('\n\n');
		const base = updateHeaderMetadata(existingMarkdown);
		if (!appended) {
			return { markdown: base, updatedCount: 0, addedCount: 0, preservedComments: 0 };
		}
		const bibtexIdx = base.lastIndexOf('\n## BibTeX\n');
		const combined =
			bibtexIdx !== -1
				? `${base.slice(0, bibtexIdx).trimEnd()}\n\n${appended}\n${base.slice(bibtexIdx)}`
				: `${base.trimEnd()}\n\n${appended}\n`;
		return {
			markdown: combined,
			updatedCount: 0,
			addedCount: filtered.length,
			preservedComments: 0,
		};
	}

	const outParts: string[] = [];
	let cursor = 0;
	for (let idx = 0; idx < spans.length; idx += 1) {
		const span = spans[idx]!;
		outParts.push(existingMarkdown.slice(cursor, span.start));

		const updatedAnnot = annotById.get(span.id);
		if (updatedAnnot) {
			outParts.push(renderAnnotationBlock(updatedAnnot, cleanPath, options));
			updatedCount += 1;
		} else {
			outParts.push(existingMarkdown.slice(span.start, span.end));
		}

		const nextBoundary = idx + 1 < spans.length ? spans[idx + 1]!.start : existingMarkdown.length;
		const trailing = existingMarkdown.slice(span.end, nextBoundary);
		const commentBeforeHeading = trailing.split(/\r?\n## /)[0] ?? '';
		if (commentBeforeHeading.trim().length > 0) {
			preservedComments += 1;
		}

		cursor = span.end;
	}
	outParts.push(existingMarkdown.slice(cursor));

	let merged = outParts.join('');

	const addedAnnotations = filtered.filter((a) => !existingIds.has(a.id));
	if (addedAnnotations.length > 0) {
		const newBlocks = addedAnnotations.map((a) => renderAnnotationBlock(a, cleanPath, options)).join('\n\n');
		const bibtexIdx = merged.lastIndexOf('\n## BibTeX\n');
		if (bibtexIdx !== -1) {
			merged = `${merged.slice(0, bibtexIdx).trimEnd()}\n\n${newBlocks}\n${merged.slice(bibtexIdx)}`;
		} else {
			merged = `${merged.trimEnd()}\n\n${newBlocks}\n`;
		}
	}

	merged = updateHeaderMetadata(merged);

	return {
		markdown: merged,
		updatedCount,
		addedCount: addedAnnotations.length,
		preservedComments,
	};
}

/**
 * Pro: Compiles highlights across multiple PDF documents in a folder into a single literature-review note
 * grouped by `color`, `topic`, `author`, or `file`.
 */
export function buildBatchFolderDigest(
	docs: readonly ParsedPdfDocument[],
	folderPath: string,
	groupBy: BatchGroupBy,
	options: DigestFormatOptions,
): string {
	const nowIso = options.nowIso ?? new Date().toISOString().slice(0, 10);
	const cleanFolder = folderPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '') || 'Vault root';

	interface Entry {
		doc: ParsedPdfDocument;
		annotation: PdfAnnotation;
		groupKey: string;
	}

	const entries: Entry[] = [];
	for (const doc of docs) {
		const filtered = filterAnnotations(doc.annotations, options.includeStickyNotes);
		for (const annot of filtered) {
			let groupKey: string;
			if (groupBy === 'color') {
				groupKey = classifyColor(annot.colorRgb).name;
			} else if (groupBy === 'author') {
				groupKey = annot.author || doc.metadata.author || 'Unknown author';
			} else if (groupBy === 'topic') {
				groupKey = doc.metadata.subject || doc.metadata.keywords[0] || 'General';
			} else {
				groupKey = doc.metadata.title || basenameWithoutExt(doc.filePath);
			}
			entries.push({ doc, annotation: annot, groupKey });
		}
	}

	const grouped = new Map<string, Entry[]>();
	for (const entry of entries) {
		const list = grouped.get(entry.groupKey) ?? [];
		list.push(entry);
		grouped.set(entry.groupKey, list);
	}

	const sortedGroupNames = [...grouped.keys()].sort((a, b) => a.localeCompare(b));

	const lines: string[] = [
		'---',
		`folder: ${escapeYamlString(cleanFolder)}`,
		`grouped_by: ${groupBy}`,
		`compiled_at: ${nowIso}`,
		`pdf_count: ${docs.length}`,
		`annotation_count: ${entries.length}`,
		'---',
		'',
		`# Literature Review Digest — ${cleanFolder}`,
		'',
		`Compiled ${entries.length} annotations from ${docs.length} PDFs, grouped by **${groupBy}**.`,
		'',
		'## Sources',
		'',
		'| Document | Author | Year | Annotations |',
		'| --- | --- | --- | ---: |',
	];

	for (const doc of docs) {
		const count = filterAnnotations(doc.annotations, options.includeStickyNotes).length;
		const cleanPath = doc.filePath.replace(/\\/g, '/').replace(/^\/+/, '');
		const label = escapeTableCell(doc.metadata.title || basenameWithoutExt(cleanPath));
		const author = escapeTableCell(doc.metadata.author || '—');
		const year = escapeTableCell(doc.metadata.year || '—');
		lines.push(`| [[${cleanPath}\\|${label}]] | ${author} | ${year} | ${count} |`);
	}
	lines.push('');

	for (const groupName of sortedGroupNames) {
		lines.push(`## ${groupName}`, '');
		const groupEntries = grouped.get(groupName) ?? [];
		for (const item of groupEntries) {
			lines.push(renderAnnotationBlock(item.annotation, item.doc.filePath, options), '');
		}
	}

	return `${lines.join('\n').trimEnd()}\n`;
}

/** Golden spec vector runner used by packages/spec/vectors/pdf-highlight-digest.json. */
export interface DigestVectorInput {
	mode: 'single' | 'resync' | 'batch' | 'bibtex';
	filePath?: string;
	existingMarkdown?: string;
	groupBy?: BatchGroupBy;
	metadata?: Partial<PdfDocumentMetadata>;
	annotations?: PdfAnnotation[];
	documents?: {
		filePath: string;
		metadata?: Partial<PdfDocumentMetadata>;
		annotations: PdfAnnotation[];
	}[];
}

export interface DigestVectorOutput {
	markdown: string;
	annotationCount?: number;
	preservedComments?: number;
	addedCount?: number;
	citekey?: string;
}

function normalizeMeta(partial?: Partial<PdfDocumentMetadata>): PdfDocumentMetadata {
	return {
		title: partial?.title ?? '',
		author: partial?.author ?? '',
		subject: partial?.subject ?? '',
		keywords: partial?.keywords ?? [],
		year: partial?.year ?? '',
		creationDate: partial?.creationDate ?? '',
		producer: partial?.producer ?? '',
	};
}

export function runDigestVector(input: DigestVectorInput): DigestVectorOutput {
	if (input.mode === 'single') {
		const doc: ParsedPdfDocument = {
			filePath: input.filePath ?? 'Paper.pdf',
			pageCount: Math.max(1, ...(input.annotations ?? []).map((a) => a.page)),
			metadata: normalizeMeta(input.metadata),
			annotations: input.annotations ?? [],
		};
		const markdown = buildSingleDigest(doc, {
			includeStickyNotes: true,
			showColorBadges: true,
			nowIso: '2026-11-26',
		});
		return { markdown, annotationCount: doc.annotations.length };
	}

	if (input.mode === 'resync') {
		const doc: ParsedPdfDocument = {
			filePath: input.filePath ?? 'Paper.pdf',
			pageCount: Math.max(1, ...(input.annotations ?? []).map((a) => a.page)),
			metadata: normalizeMeta(input.metadata),
			annotations: input.annotations ?? [],
		};
		const res = mergeDigestResync(input.existingMarkdown ?? '', doc, {
			includeStickyNotes: true,
			showColorBadges: true,
			isPro: true,
			nowIso: '2026-11-26',
		});
		return {
			markdown: res.markdown,
			preservedComments: res.preservedComments,
			addedCount: res.addedCount,
		};
	}

	if (input.mode === 'batch') {
		const docs: ParsedPdfDocument[] = (input.documents ?? []).map((d) => ({
			filePath: d.filePath,
			pageCount: Math.max(1, ...d.annotations.map((a) => a.page)),
			metadata: normalizeMeta(d.metadata),
			annotations: d.annotations,
		}));
		const markdown = buildBatchFolderDigest(docs, 'Papers', input.groupBy ?? 'color', {
			includeStickyNotes: true,
			showColorBadges: true,
			isPro: true,
			nowIso: '2026-11-26',
		});
		const annotationCount = docs.reduce((sum, d) => sum + d.annotations.length, 0);
		return { markdown, annotationCount };
	}

	const meta = normalizeMeta(input.metadata);
	const filePath = input.filePath ?? 'Paper.pdf';
	const doc: ParsedPdfDocument = {
		filePath,
		pageCount: Math.max(1, ...(input.annotations ?? []).map((a) => a.page)),
		metadata: meta,
		annotations: input.annotations ?? [],
	};
	const markdown = buildSingleDigest(doc, {
		includeStickyNotes: true,
		showColorBadges: true,
		includeBibtex: true,
		isPro: true,
		nowIso: '2026-11-26',
	});
	return { markdown, citekey: generateCitekey(meta, filePath) };
}
