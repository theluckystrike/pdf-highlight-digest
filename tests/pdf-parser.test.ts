import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { deflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
	buildBatchFolderDigest,
	buildBibtexBlock,
	buildSingleDigest,
	classifyColor,
	extractSourcePdfCandidates,
	extractSourcePdfPath,
	generateCitekey,
	mergeDigestResync,
	runDigestVector,
	type DigestVectorInput,
} from '../src/digest';
import {
	buildSamplePdfBytes,
	decodePdfHexString,
	decodePdfLiteralString,
	normalizePdfColor,
	parsePdfAnnotations,
	parsePdfAnnotationsAsync,
	parsePdfDate,
} from '../src/pdf-parser';

function latin1ToBytes(str: string): Uint8Array {
	const out = new Uint8Array(str.length);
	for (let i = 0; i < str.length; i += 1) {
		out[i] = str.charCodeAt(i) & 0xff;
	}
	return out;
}

describe('PDF string, date, and color decoders', () => {
	it('decodes literal strings with escaped parens, newlines, and octal codes', () => {
		const res = decodePdfLiteralString('(Hello \\(world\\)\\nLine 2 \\223fi)', 0);
		expect(res.value).toBe('Hello (world)\nLine 2 \ufb01fi');
	});

	it('decodes UTF-16BE hex strings with BOM', () => {
		// "Café" in UTF-16BE: 0043 0061 0066 00E9
		const res = decodePdfHexString('<FEFF00430061006600E9>', 0);
		expect(res.value).toBe('Café');
	});

	it('parses PDF date strings to ISO YYYY-MM-DD', () => {
		expect(parsePdfDate('D:20261126153000Z')).toBe('2026-11-26');
		expect(parsePdfDate('D:202504')).toBe('2025-04-01');
		expect(parsePdfDate('invalid')).toBe('');
	});

	it('normalizes Gray, RGB, and CMYK colors and classifies color badges', () => {
		expect(classifyColor(normalizePdfColor([1, 0.92, 0.23])).name).toBe('Yellow');
		expect(classifyColor(normalizePdfColor([0.2, 0.8, 0.35])).name).toBe('Green');
		expect(classifyColor(normalizePdfColor([0.22, 0.52, 0.96])).name).toBe('Blue');
		expect(classifyColor(normalizePdfColor([0.9, 0.2, 0.2])).name).toBe('Red');
		expect(classifyColor(normalizePdfColor([0.5])).name).toBe('Gray');
		expect(classifyColor(normalizePdfColor([0, 1, 1, 0])).name).toBe('Red');
	});
});

describe('Pure TypeScript PDF annotation parser', () => {
	it('parses multi-page highlights, underlines, sticky notes, UTF-16BE text, author, date, color, and reading order', () => {
		const bytes = buildSamplePdfBytes({
			pageCount: 2,
			metadata: {
				title: 'Neural Scaling Laws',
				author: 'Ada Lovelace',
				subject: 'Machine Learning',
				keywords: ['scaling', 'transformers'],
				year: '2026',
			},
			annotations: [
				{
					page: 1,
					subtype: 'Underline',
					text: 'Lower on page 1',
					author: 'Ben',
					date: '2026-11-21',
					colorRgb: [0.22, 0.52, 0.96],
					rect: [72, 300, 350, 320],
				},
				{
					page: 1,
					subtype: 'Highlight',
					text: 'Higher on page 1 (Café)',
					author: 'Ada',
					date: '2026-11-20',
					colorRgb: [1, 0.92, 0.23],
					rect: [72, 680, 420, 700],
					encodeAsUtf16Hex: true,
				},
				{
					page: 2,
					subtype: 'Text',
					text: 'Sticky note on page 2',
					author: 'Cara',
					date: '2026-11-22',
					colorRgb: [0.9, 0.22, 0.22],
					rect: [72, 500, 120, 540],
				},
			],
		});

		const parsed = parsePdfAnnotations(bytes, 'Research/Scaling.pdf');
		expect(parsed.pageCount).toBe(2);
		expect(parsed.metadata.title).toBe('Neural Scaling Laws');
		expect(parsed.metadata.author).toBe('Ada Lovelace');
		expect(parsed.metadata.keywords).toEqual(['scaling', 'transformers']);
		expect(parsed.annotations).toHaveLength(3);

		// Reading order: higher y2 on page 1 comes first
		expect(parsed.annotations[0]!.page).toBe(1);
		expect(parsed.annotations[0]!.text).toBe('Higher on page 1 (Café)');
		expect(parsed.annotations[0]!.subtype).toBe('Highlight');
		expect(parsed.annotations[0]!.author).toBe('Ada');
		expect(parsed.annotations[0]!.date).toBe('2026-11-20');
		expect(classifyColor(parsed.annotations[0]!.colorRgb).name).toBe('Yellow');

		expect(parsed.annotations[1]!.page).toBe(1);
		expect(parsed.annotations[1]!.text).toBe('Lower on page 1');
		expect(parsed.annotations[1]!.subtype).toBe('Underline');
		expect(parsed.annotations[1]!.author).toBe('Ben');
		expect(parsed.annotations[1]!.date).toBe('2026-11-21');
		expect(classifyColor(parsed.annotations[1]!.colorRgb).name).toBe('Blue');

		expect(parsed.annotations[2]!.page).toBe(2);
		expect(parsed.annotations[2]!.subtype).toBe('Text');
		expect(parsed.annotations[2]!.text).toBe('Sticky note on page 2');
		expect(parsed.annotations[2]!.author).toBe('Cara');
		expect(classifyColor(parsed.annotations[2]!.colorRgb).name).toBe('Red');
	});

	it('parses delimiter-adjacent obj<<...>> headers without whitespace', () => {
		const raw = [
			'%PDF-1.4',
			'1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj',
			'2 0 obj<</Type/Pages/Count 1/Kids[3 0 R]>>endobj',
			'3 0 obj<</Type/Page/Parent 2 0 R/Annots[4 0 R]>>endobj',
			'4 0 obj<</Type/Annot/Subtype/Highlight/Contents(Minified PDF highlight)/C[1 0.9 0.2]/Rect[10 500 200 520]>>endobj',
			'trailer<</Root 1 0 R>>',
			'%%EOF',
		].join('\n');
		const parsed = parsePdfAnnotations(latin1ToBytes(raw), 'Minified.pdf');
		expect(parsed.pageCount).toBe(1);
		expect(parsed.annotations).toHaveLength(1);
		expect(parsed.annotations[0]!.text).toBe('Minified PDF highlight');
	});

	it('decompresses PDF 1.5+ FlateDecode /ObjStm object streams and /XRef streams', async () => {
		const obj1 = '<</Type /Catalog /Pages 2 0 R>>';
		const obj2 = '<</Type /Pages /Count 1 /Kids [3 0 R]>>';
		const obj3 = '<</Type /Page /Parent 2 0 R /Annots [4 0 R]>>';
		const obj4 =
			'<</Type /Annot /Subtype /Highlight /Contents (Compressed ObjStm highlight) /T (Ada) /C [0.2 0.8 0.35] /Rect [72 600 400 620]>>';

		const off1 = 0;
		const off2 = obj1.length + 1;
		const off3 = off2 + obj2.length + 1;
		const off4 = off3 + obj3.length + 1;
		const header = `1 ${off1} 2 ${off2} 3 ${off3} 4 ${off4} `;
		const uncompressed = `${header}${obj1} ${obj2} ${obj3} ${obj4}`;
		const compressed = deflateSync(Buffer.from(uncompressed, 'latin1'));

		const prefix = `%PDF-1.5\n5 0 obj\n<< /Type /ObjStm /N 4 /First ${header.length} /Filter /FlateDecode /Length ${compressed.byteLength} >>\nstream\n`;
		const suffix = `\nendstream\nendobj\n6 0 obj\n<< /Type /XRef /Size 7 /Root 1 0 R /Length 0 >>\nstream\n\nendstream\nendobj\n%%EOF\n`;

		const prefixBytes = latin1ToBytes(prefix);
		const suffixBytes = latin1ToBytes(suffix);
		const full = new Uint8Array(prefixBytes.length + compressed.byteLength + suffixBytes.length);
		full.set(prefixBytes, 0);
		full.set(compressed, prefixBytes.length);
		full.set(suffixBytes, prefixBytes.length + compressed.byteLength);

		const parsed = await parsePdfAnnotationsAsync(full, 'Modern15.pdf');
		expect(parsed.pageCount).toBe(1);
		expect(parsed.annotations).toHaveLength(1);
		expect(parsed.annotations[0]!.text).toBe('Compressed ObjStm highlight');
		expect(parsed.annotations[0]!.author).toBe('Ada');
		expect(classifyColor(parsed.annotations[0]!.colorRgb).name).toBe('Green');
	});

	it('lets later /ObjStm incremental updates supersede earlier object definitions', async () => {
		const buildObjStm = (entries: { num: number; body: string }[], stmObjNum: number): Uint8Array => {
			let header = '';
			let bodies = '';
			for (const e of entries) {
				header += `${e.num} ${bodies.length} `;
				bodies += `${e.body} `;
			}
			const compressed = deflateSync(Buffer.from(`${header}${bodies}`, 'latin1'));
			const pre = latin1ToBytes(
				`${stmObjNum} 0 obj\n<< /Type /ObjStm /N ${entries.length} /First ${header.length} /Filter /FlateDecode /Length ${compressed.byteLength} >>\nstream\n`,
			);
			const post = latin1ToBytes('\nendstream\nendobj\n');
			const out = new Uint8Array(pre.length + compressed.byteLength + post.length);
			out.set(pre, 0);
			out.set(compressed, pre.length);
			out.set(post, pre.length + compressed.byteLength);
			return out;
		};

		const stm1 = buildObjStm(
			[
				{ num: 1, body: '<</Type /Catalog /Pages 2 0 R>>' },
				{ num: 2, body: '<</Type /Pages /Count 1 /Kids [3 0 R]>>' },
				{ num: 3, body: '<</Type /Page /Parent 2 0 R>>' },
			],
			10,
		);
		// Incremental update: new /ObjStm overrides page 3 with /Annots [4 0 R]
		const stm2 = buildObjStm(
			[
				{ num: 3, body: '<</Type /Page /Parent 2 0 R /Annots [4 0 R]>>' },
				{
					num: 4,
					body: '<</Type /Annot /Subtype /Highlight /Contents (Added in incremental ObjStm) /C [1 0.9 0.2] /Rect [72 600 400 620]>>',
				},
			],
			11,
		);
		const head = latin1ToBytes('%PDF-1.5\n');
		const tail = latin1ToBytes('12 0 obj\n<< /Type /XRef /Size 13 /Root 1 0 R /Length 0 >>\nstream\n\nendstream\nendobj\n%%EOF\n');
		const full = new Uint8Array(head.length + stm1.length + stm2.length + tail.length);
		let off = 0;
		for (const part of [head, stm1, stm2, tail]) {
			full.set(part, off);
			off += part.length;
		}

		const parsed = await parsePdfAnnotationsAsync(full, 'Incremental.pdf');
		expect(parsed.annotations).toHaveLength(1);
		expect(parsed.annotations[0]!.text).toBe('Added in incremental ObjStm');
	});

	it('rejects encrypted PDFs with a clear error message', () => {
		const raw = '%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R /Encrypt 2 0 R >>\n%%EOF\n';
		expect(() => parsePdfAnnotations(latin1ToBytes(raw), 'Locked.pdf')).toThrow(/Encrypted PDFs are not supported/);
	});
});

describe('Markdown digest, incremental re-sync, batch folder compiler, and BibTeX', () => {
	it('generates deep page backlinks, color badges, custom Pro templates without $ corruption, and handles apostrophe paths', () => {
		const bytes = buildSamplePdfBytes({
			pageCount: 1,
			metadata: { title: 'Attention Study', author: 'Grace Hopper', year: '2025' },
			annotations: [
				{
					page: 1,
					subtype: 'Highlight',
					text: 'Energy equation $$E=mc^2$$ holds.',
					author: 'Grace',
					date: '2026-11-20',
					colorRgb: [0.2, 0.8, 0.35],
					rect: [72, 650, 400, 670],
				},
			],
		});
		const doc = parsePdfAnnotations(bytes, "Papers/O'Reilly Attention.pdf");
		const freeMd = buildSingleDigest(doc, {
			includeStickyNotes: true,
			showColorBadges: true,
			isPro: false,
			nowIso: '2026-11-26',
		});
		expect(freeMd).toContain("[[Papers/O'Reilly Attention.pdf#page=1]]");
		expect(freeMd).toContain('Green');
		expect(freeMd).toContain('> [!quote]');
		expect(extractSourcePdfPath(freeMd)).toBe("Papers/O'Reilly Attention.pdf");

		const proMd = buildSingleDigest(doc, {
			includeStickyNotes: true,
			showColorBadges: true,
			calloutType: 'note',
			customTemplate:
				'> [!{{callout}}] {{color}} p{{page}} {{file}} {{date}} on {{link}}\n{{quote_lines}}\n> Raw: {{quote}}',
			includeBibtex: true,
			isPro: true,
			nowIso: '2026-11-26',
		});
		expect(proMd).toContain("> [!note] Green p1 O'Reilly Attention 2026-11-20 on [[Papers/O'Reilly Attention.pdf#page=1]]");
		expect(proMd).toContain('> Energy equation $$E=mc^2$$ holds.');
		expect(proMd).toContain('> Raw: Energy equation $$E=mc^2$$ holds.');
		expect(proMd).toContain('citekey: hopper2025attention');
		expect(proMd).toContain('@article{hopper2025attention,');

		// Verify standalone CR (\r) line breaks stay inside callout blocks (macOS Preview / Acrobat notes)
		const crDoc = {
			...doc,
			annotations: [
				{
					...doc.annotations[0]!,
					text: 'Line one\rLine two\r\nLine three',
				},
			],
		};
		const crMd = buildSingleDigest(crDoc, {
			includeStickyNotes: true,
			showColorBadges: true,
			isPro: false,
			nowIso: '2026-11-26',
		});
		expect(crMd).toContain('> Line one\n> Line two\n> Line three');
		expect(crMd).not.toContain('\r');

		// Verify moved PDF wikilink takes priority over stale source_path
		const movedMd = '---\nsource: "[[Research/Moved.pdf]]"\nsource_path: "Inbox/Old.pdf"\n---\n';
		expect(extractSourcePdfCandidates(movedMd)).toEqual(['Research/Moved.pdf', 'Inbox/Old.pdf']);
	});

	it('updates edited annotation text in place on incremental re-sync without duplicating and preserves commentary', () => {
		const doc1 = parsePdfAnnotations(
			buildSamplePdfBytes({
				pageCount: 2,
				annotations: [
					{
						page: 1,
						subtype: 'Highlight',
						text: 'Original highlight with typo.',
						author: 'Ada',
						date: '2026-11-20',
						colorRgb: [1, 0.92, 0.23],
						rect: [72, 680, 400, 700],
					},
				],
			}),
			'Papers/Sync.pdf',
		);
		const initial = buildSingleDigest(doc1, {
			includeStickyNotes: true,
			showColorBadges: true,
			isPro: true,
			nowIso: '2026-11-26',
		});
		const endIdx = initial.indexOf('<!-- phd:end');
		const nl = initial.indexOf('\n', endIdx);
		const withUserNote = `${initial.slice(0, nl + 1)}\nMy personal synthesis paragraph.\n${initial.slice(nl + 1)}`;

		// Same bounding box rect, edited text + 1 newly added annotation on page 2
		const doc2 = parsePdfAnnotations(
			buildSamplePdfBytes({
				pageCount: 2,
				annotations: [
					{
						page: 1,
						subtype: 'Highlight',
						text: 'Corrected highlight text.',
						author: 'Ada',
						date: '2026-11-20',
						colorRgb: [1, 0.92, 0.23],
						rect: [72, 680, 400, 700],
					},
					{
						page: 2,
						subtype: 'Underline',
						text: 'Newly added underline on page 2.',
						author: 'Ada',
						date: '2026-11-24',
						colorRgb: [0.22, 0.52, 0.96],
						rect: [72, 540, 380, 560],
					},
				],
			}),
			'Papers/Sync.pdf',
		);

		const merged = mergeDigestResync(withUserNote, doc2, {
			includeStickyNotes: true,
			showColorBadges: true,
			isPro: true,
			nowIso: '2026-11-26',
		});

		expect(merged.updatedCount).toBe(1);
		expect(merged.preservedComments).toBe(1);
		expect(merged.addedCount).toBe(1);
		expect(merged.markdown).toContain('Corrected highlight text.');
		expect(merged.markdown).not.toContain('Original highlight with typo.');
		expect(merged.markdown).toContain('My personal synthesis paragraph.');
		expect(merged.markdown).toContain('Newly added underline on page 2.');
		expect(merged.markdown).toContain('[[Papers/Sync.pdf#page=2]]');
	});

	it('compiles batch folder digests grouped by topic, author, and file', () => {
		const docA = parsePdfAnnotations(
			buildSamplePdfBytes({
				pageCount: 1,
				metadata: { title: 'Compilers | Part 1', author: 'Grace Hopper', subject: 'Systems', year: '2025' },
				annotations: [
					{
						page: 1,
						subtype: 'Highlight',
						text: 'Loop unrolling reduces branch overhead.',
						author: 'Grace Hopper',
						colorRgb: [1, 0.92, 0.23],
						rect: [72, 680, 400, 700],
					},
				],
			}),
			'Lab/Compilers.pdf',
		);
		const opts = {
			includeStickyNotes: true,
			showColorBadges: true,
			isPro: true,
			nowIso: '2026-11-26',
		};
		const byTopic = buildBatchFolderDigest([docA], 'Lab', 'topic', opts);
		expect(byTopic).toContain('## Systems');
		expect(byTopic).toContain('[[Lab/Compilers.pdf#page=1]]');
		expect(byTopic).toContain('Compilers \\| Part 1');

		const byAuthor = buildBatchFolderDigest([docA], 'Lab', 'author', opts);
		expect(byAuthor).toContain('## Grace Hopper');

		const byFile = buildBatchFolderDigest([docA], 'Lab', 'file', opts);
		expect(byFile).toContain('## Compilers | Part 1');

		expect(generateCitekey(docA.metadata, docA.filePath)).toBe('hopper2025compilers');
		expect(buildBibtexBlock(docA.metadata, docA.filePath)).toContain('@article{hopper2025compilers,');
	});
});

describe('Golden spec vectors (packages/spec/vectors/pdf-highlight-digest.json)', () => {
	it('passes all golden spec vectors when present', () => {
		const vectorPath = resolve(__dirname, '../../../packages/spec/vectors/pdf-highlight-digest.json');
		if (!existsSync(vectorPath)) return;
		const vectors = JSON.parse(readFileSync(vectorPath, 'utf8')) as {
			cases: Array<{
				name: string;
				args: unknown[];
				expected: {
					contains: string[];
					annotationCount?: number;
					preservedComments?: number;
					addedCount?: number;
					citekey?: string;
				};
			}>;
		};
		for (const c of vectors.cases) {
			const res = runDigestVector(c.args[0] as unknown as DigestVectorInput);
			for (const fragment of c.expected.contains) {
				expect(res.markdown, c.name).toContain(fragment);
			}
			if ('annotationCount' in c.expected && typeof c.expected.annotationCount === 'number') {
				expect(res.annotationCount, c.name).toBe(c.expected.annotationCount);
			}
			if ('preservedComments' in c.expected && typeof c.expected.preservedComments === 'number') {
				expect(res.preservedComments, c.name).toBe(c.expected.preservedComments);
			}
			if ('addedCount' in c.expected && typeof c.expected.addedCount === 'number') {
				expect(res.addedCount, c.name).toBe(c.expected.addedCount);
			}
			if ('citekey' in c.expected && typeof c.expected.citekey === 'string') {
				expect(res.citekey, c.name).toBe(c.expected.citekey);
			}
		}
	});
});
