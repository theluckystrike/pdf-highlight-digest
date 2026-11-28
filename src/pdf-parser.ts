/**
 * Pure TypeScript local PDF annotation and metadata parser.
 * Supports PDF 1.0–1.7 indirect objects, delimiter-adjacent headers, incremental updates,
 * and PDF 1.5+ Flate-compressed object streams (/ObjStm) & cross-reference streams (/XRef).
 * Zero network calls, zero native binaries, zero Node-only imports (desktop + mobile compatible).
 */

export type PdfAnnotationSubtype =
	| 'Highlight'
	| 'Underline'
	| 'Squiggly'
	| 'StrikeOut'
	| 'Text'
	| 'FreeText';

export interface PdfAnnotation {
	/** Stable deterministic identifier for incremental re-sync (e.g. p3-a1b2c3d4). */
	id: string;
	/** 1-based page number inside the PDF. */
	page: number;
	/** PDF annotation subtype. */
	subtype: PdfAnnotationSubtype;
	/** Extracted highlight text or sticky-note commentary. */
	text: string;
	/** Optional annotation author (/T). */
	author: string;
	/** Optional ISO date YYYY-MM-DD (/M or /CreationDate). */
	date: string;
	/** Normalized RGB color [0..1, 0..1, 0..1], or null if unspecified. */
	colorRgb: [number, number, number] | null;
	/** Bounding box [x1, y1, x2, y2] in PDF user space (bottom-left origin), or null. */
	rect: [number, number, number, number] | null;
}

export interface PdfDocumentMetadata {
	title: string;
	author: string;
	subject: string;
	keywords: string[];
	year: string;
	creationDate: string;
	producer: string;
}

export interface ParsedPdfDocument {
	filePath: string;
	pageCount: number;
	metadata: PdfDocumentMetadata;
	annotations: PdfAnnotation[];
}

const SUPPORTED_SUBTYPES: ReadonlySet<string> = new Set<PdfAnnotationSubtype>([
	'Highlight',
	'Underline',
	'Squiggly',
	'StrikeOut',
	'Text',
	'FreeText',
]);

const MAX_OBJECT_TRAVERSAL_DEPTH = 32;

/** Deterministic FNV-1a 32-bit hash formatted as 8 lowercase hex chars. */
export function fnv1aHex(input: string): string {
	let hash = 0x811c9dc5;
	for (let i = 0; i < input.length; i += 1) {
		hash ^= input.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return hash.toString(16).padStart(8, '0');
}

/**
 * Builds a stable annotation ID for incremental re-sync:
 * 1. Uses the PDF spec unique annotation name (/NM) when present.
 * 2. Otherwise hashes page + subtype + quantized /Rect (without text, so editing a note updates in place).
 * 3. Falls back to hashing text only when neither /NM nor /Rect is present.
 */
export function makeAnnotationId(
	page: number,
	subtype: PdfAnnotationSubtype,
	text: string,
	rect: [number, number, number, number] | null,
	nm = '',
): string {
	const cleanNm = nm.trim();
	if (cleanNm.length > 0) {
		return `p${page}-${fnv1aHex(`nm|${cleanNm}`)}`;
	}
	if (rect) {
		const rectKey = rect.map((n) => Math.round(n)).join(',');
		return `p${page}-${fnv1aHex(`${page}|${subtype}|${rectKey}`)}`;
	}
	return `p${page}-${fnv1aHex(`${page}|${subtype}|${text.trim().slice(0, 120)}`)}`;
}

/** Decodes raw Latin-1 bytes to a JS string without losing byte values 0x80..0xFF. */
function bytesToLatin1(bytes: Uint8Array): string {
	const chunkSize = 0x4000;
	const parts: string[] = [];
	for (let i = 0; i < bytes.length; i += chunkSize) {
		const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
		let chunk = '';
		for (let j = 0; j < slice.length; j += 1) {
			chunk += String.fromCharCode(slice[j]!);
		}
		parts.push(chunk);
	}
	return parts.join('');
}

/** PDFDocEncoding table for 0x80..0xA0 (differences from Latin-1). */
const PDF_DOC_HIGH: Record<number, number> = {
	0x80: 0x2022,
	0x81: 0x2020,
	0x82: 0x2021,
	0x83: 0x2026,
	0x84: 0x2014,
	0x85: 0x2013,
	0x86: 0x0192,
	0x87: 0x2044,
	0x88: 0x2039,
	0x89: 0x203a,
	0x8a: 0x2212,
	0x8b: 0x2030,
	0x8c: 0x201e,
	0x8d: 0x201c,
	0x8e: 0x201d,
	0x8f: 0x2018,
	0x90: 0x2019,
	0x91: 0x201a,
	0x92: 0x2122,
	0x93: 0xfb01,
	0x94: 0xfb02,
	0x95: 0x0141,
	0x96: 0x0152,
	0x97: 0x0160,
	0x98: 0x0178,
	0x99: 0x017d,
	0x9a: 0x0131,
	0x9b: 0x0142,
	0x9c: 0x0153,
	0x9d: 0x0161,
	0x9e: 0x017e,
	0xa0: 0x20ac,
};

function decodePdfBytes(rawBytes: number[]): string {
	// UTF-16BE with BOM (0xFE 0xFF), decoded in chunks to avoid call-stack overflow on large notes
	if (rawBytes.length >= 2 && rawBytes[0] === 0xfe && rawBytes[1] === 0xff) {
		const parts: string[] = [];
		const chunkUnits = 0x2000;
		for (let i = 2; i + 1 < rawBytes.length; i += chunkUnits * 2) {
			const units: number[] = [];
			const end = Math.min(rawBytes.length - 1, i + chunkUnits * 2);
			for (let j = i; j < end; j += 2) {
				units.push(((rawBytes[j]! & 0xff) << 8) | (rawBytes[j + 1]! & 0xff));
			}
			parts.push(String.fromCharCode(...units));
		}
		return parts.join('');
	}
	// UTF-8 with BOM (0xEF 0xBB 0xBF)
	if (rawBytes.length >= 3 && rawBytes[0] === 0xef && rawBytes[1] === 0xbb && rawBytes[2] === 0xbf) {
		try {
			return new TextDecoder('utf-8').decode(Uint8Array.from(rawBytes.slice(3)));
		} catch {
			// Fall through to PDFDocEncoding
		}
	}
	let out = '';
	for (let i = 0; i < rawBytes.length; i += 1) {
		const b = rawBytes[i]! & 0xff;
		const mapped = PDF_DOC_HIGH[b];
		out += String.fromCharCode(mapped ?? b);
	}
	return out;
}

/** Decodes a PDF literal string `(...)` starting at index of `(`. */
export function decodePdfLiteralString(src: string, startIndex: number): { value: string; nextIndex: number } {
	let i = startIndex + 1;
	let depth = 1;
	const bytes: number[] = [];

	while (i < src.length && depth > 0) {
		const ch = src[i]!;
		if (ch === '\\') {
			i += 1;
			if (i >= src.length) break;
			const next = src[i]!;
			if (next === 'n') {
				bytes.push(0x0a);
				i += 1;
			} else if (next === 'r') {
				bytes.push(0x0d);
				i += 1;
			} else if (next === 't') {
				bytes.push(0x09);
				i += 1;
			} else if (next === 'b') {
				bytes.push(0x08);
				i += 1;
			} else if (next === 'f') {
				bytes.push(0x0c);
				i += 1;
			} else if (next === '(' || next === ')' || next === '\\') {
				bytes.push(next.charCodeAt(0));
				i += 1;
			} else if (next === '\r') {
				i += 1;
				if (src[i] === '\n') i += 1;
			} else if (next === '\n') {
				i += 1;
			} else if (next >= '0' && next <= '7') {
				let oct = next;
				i += 1;
				for (let k = 0; k < 2 && i < src.length; k += 1) {
					const d = src[i]!;
					if (d >= '0' && d <= '7') {
						oct += d;
						i += 1;
					} else {
						break;
					}
				}
				bytes.push(Number.parseInt(oct, 8) & 0xff);
			} else {
				bytes.push(next.charCodeAt(0));
				i += 1;
			}
			continue;
		}
		if (ch === '(') {
			depth += 1;
			bytes.push(0x28);
			i += 1;
			continue;
		}
		if (ch === ')') {
			depth -= 1;
			if (depth > 0) bytes.push(0x29);
			i += 1;
			continue;
		}
		if (ch === '\r') {
			bytes.push(0x0a);
			i += 1;
			if (src[i] === '\n') i += 1;
			continue;
		}
		bytes.push(ch.charCodeAt(0) & 0xff);
		i += 1;
	}

	return { value: decodePdfBytes(bytes), nextIndex: i };
}

/** Decodes a PDF hex string `<...>` starting at index of `<`. */
export function decodePdfHexString(src: string, startIndex: number): { value: string; nextIndex: number } {
	const end = src.indexOf('>', startIndex + 1);
	const rawHex = (end === -1 ? src.slice(startIndex + 1) : src.slice(startIndex + 1, end)).replace(/\s+/g, '');
	const padded = rawHex.length % 2 === 1 ? `${rawHex}0` : rawHex;
	const bytes: number[] = [];
	for (let i = 0; i + 1 < padded.length; i += 2) {
		const byte = Number.parseInt(padded.slice(i, i + 2), 16);
		if (!Number.isNaN(byte)) bytes.push(byte);
	}
	return {
		value: decodePdfBytes(bytes),
		nextIndex: end === -1 ? src.length : end + 1,
	};
}

/** Parses a PDF date string `D:YYYYMMDDHHmmSS...` into `YYYY-MM-DD`. */
export function parsePdfDate(raw: string): string {
	const match = /D:(\d{4})(\d{2})?(\d{2})?/.exec(raw.trim());
	if (!match) return '';
	const year = match[1]!;
	const month = match[2] ?? '01';
	const day = match[3] ?? '01';
	return `${year}-${month}-${day}`;
}

/** Strips basic XML tags from a PDF /RC rich-text string safely without DOM parsing. */
function stripRichTextTags(rc: string): string {
	return rc
		.replace(/<[^>]*>/g, ' ')
		.replace(/&amp;/g, '&')
		.replace(/&lt;/g, '<')
		.replace(/&gt;/g, '>')
		.replace(/&quot;/g, '"')
		.replace(/&#39;/g, "'")
		.replace(/\s+/g, ' ')
		.trim();
}

/** Converts a PDF /C color array (1=Gray, 3=RGB, 4=CMYK) into normalized RGB [0..1, 0..1, 0..1]. */
export function normalizePdfColor(values: number[]): [number, number, number] | null {
	const clamp = (n: number): number => Math.max(0, Math.min(1, Number.isFinite(n) ? n : 0));
	if (values.length === 1) {
		const g = clamp(values[0]!);
		return [g, g, g];
	}
	if (values.length === 3) {
		return [clamp(values[0]!), clamp(values[1]!), clamp(values[2]!)];
	}
	if (values.length === 4) {
		const c = clamp(values[0]!);
		const m = clamp(values[1]!);
		const y = clamp(values[2]!);
		const k = clamp(values[3]!);
		return [clamp((1 - c) * (1 - k)), clamp((1 - m) * (1 - k)), clamp((1 - y) * (1 - k))];
	}
	return null;
}

interface PdfObjectMap {
	objects: Map<number, string>;
	objectPositions: Map<number, number>;
	trailer: string;
	streamSpans: { objNum: number; dictStr: string; dataStart: number; dataEnd: number }[];
}

/** Extracts a balanced `<< ... >>` dictionary string starting at `startIndex`. */
function extractBalancedDict(src: string, startIndex: number): { text: string; nextIndex: number } | null {
	if (src.slice(startIndex, startIndex + 2) !== '<<') return null;
	let i = startIndex + 2;
	let depth = 1;
	while (i < src.length && depth > 0) {
		const ch = src[i]!;
		if (ch === '(') {
			const lit = decodePdfLiteralString(src, i);
			i = lit.nextIndex;
			continue;
		}
		if (ch === '<' && src[i + 1] === '<') {
			depth += 1;
			i += 2;
			continue;
		}
		if (ch === '>' && src[i + 1] === '>') {
			depth -= 1;
			i += 2;
			continue;
		}
		if (ch === '<') {
			const hex = decodePdfHexString(src, i);
			i = hex.nextIndex;
			continue;
		}
		i += 1;
	}
	return { text: src.slice(startIndex, i), nextIndex: i };
}

/** Extracts a balanced `[ ... ]` array string starting at `startIndex`. */
function extractBalancedArray(src: string, startIndex: number): { text: string; nextIndex: number } | null {
	if (src[startIndex] !== '[') return null;
	let i = startIndex + 1;
	let depth = 1;
	while (i < src.length && depth > 0) {
		const ch = src[i]!;
		if (ch === '(') {
			const lit = decodePdfLiteralString(src, i);
			i = lit.nextIndex;
			continue;
		}
		if (ch === '<' && src[i + 1] !== '<') {
			const hex = decodePdfHexString(src, i);
			i = hex.nextIndex;
			continue;
		}
		if (ch === '[') {
			depth += 1;
		} else if (ch === ']') {
			depth -= 1;
		}
		i += 1;
	}
	return { text: src.slice(startIndex, i), nextIndex: i };
}

/**
 * Scans all top-level `N G obj ... endobj` definitions (including delimiter-adjacent `1 0 obj<<...>>`
 * and `1 0 obj[...]`), tracks stream spans for /ObjStm decompression, and locates the latest trailer or /XRef dict.
 */
function indexPdfObjects(pdfText: string): PdfObjectMap {
	const objects = new Map<number, string>();
	const objectPositions = new Map<number, number>();
	const streamSpans: { objNum: number; dictStr: string; dataStart: number; dataEnd: number }[] = [];
	const objPattern = /(?:^|[\r\n\s])(\d+)\s+(\d+)\s+obj(?=[\s/<([]|$)/g;
	let match: RegExpExecArray | null = objPattern.exec(pdfText);

	while (match !== null) {
		const objNum = Number.parseInt(match[1]!, 10);
		const bodyStart = match.index + match[0].length;
		let scanPos = bodyStart;

		// Skip leading whitespace
		while (scanPos < pdfText.length && /\s/.test(pdfText[scanPos]!)) scanPos += 1;

		let dictStr = '';
		let streamEndPos = -1;
		if (pdfText.slice(scanPos, scanPos + 2) === '<<') {
			const ext = extractBalancedDict(pdfText, scanPos);
			if (ext) {
				dictStr = ext.text;
				let afterDict = ext.nextIndex;
				while (afterDict < pdfText.length && /[ \t\r\n]/.test(pdfText[afterDict]!)) afterDict += 1;
				if (pdfText.slice(afterDict, afterDict + 6) === 'stream') {
					let dataStart = afterDict + 6;
					if (pdfText[dataStart] === '\r' && pdfText[dataStart + 1] === '\n') dataStart += 2;
					else if (pdfText[dataStart] === '\n' || pdfText[dataStart] === '\r') dataStart += 1;

					// Respect /Length if it's a direct integer, otherwise search for endstream and strip trailing EOL
					const parsedDict = parsePdfDict(dictStr);
					const lenTok = parsedDict.get('Length') ?? '';
					let dataEnd = -1;
					if (/^\d+$/.test(lenTok)) {
						const expectedLen = Number.parseInt(lenTok, 10);
						const candidateEnd = dataStart + expectedLen;
						const afterLen = pdfText.slice(candidateEnd, candidateEnd + 32);
						if (/^\s*endstream/.test(afterLen)) {
							dataEnd = candidateEnd;
						}
					}
					if (dataEnd === -1) {
						dataEnd = pdfText.indexOf('endstream', dataStart);
						while (dataEnd > dataStart && (pdfText[dataEnd - 1] === '\n' || pdfText[dataEnd - 1] === '\r')) {
							dataEnd -= 1;
						}
					}
					if (dataEnd !== -1) {
						streamSpans.push({ objNum, dictStr, dataStart, dataEnd });
						streamEndPos = pdfText.indexOf('endstream', dataEnd);
						if (streamEndPos !== -1) streamEndPos += 9;
					}
				}
			}
		}

		const endSearchFrom = streamEndPos !== -1 ? streamEndPos : bodyStart;
		const endIdx = pdfText.indexOf('endobj', endSearchFrom);
		if (endIdx === -1) break;

		// For stream objects, store only the dictionary in objects map; for regular objects store full body
		const body = dictStr && streamEndPos !== -1 ? dictStr : pdfText.slice(bodyStart, endIdx).trim();
		objects.set(objNum, body);
		objectPositions.set(objNum, match.index);
		objPattern.lastIndex = endIdx + 6;
		match = objPattern.exec(pdfText);
	}

	// Capture the last traditional trailer dictionary outside streams
	let trailer = '';
	const trailerPattern = /(?:^|[\r\n])trailer\s*<</g;
	let tm: RegExpExecArray | null = trailerPattern.exec(pdfText);
	while (tm !== null) {
		const dictStart = pdfText.indexOf('<<', tm.index);
		if (dictStart !== -1) {
			const extracted = extractBalancedDict(pdfText, dictStart);
			if (extracted) {
				trailer = extracted.text;
				trailerPattern.lastIndex = extracted.nextIndex;
			}
		}
		tm = trailerPattern.exec(pdfText);
	}

	// PDF 1.5+ cross-reference stream (/Type /XRef) also serves as trailer dictionary
	if (!trailer) {
		for (const span of streamSpans) {
			const d = parsePdfDict(span.dictStr);
			if (d.get('Type') === '/XRef') {
				trailer = span.dictStr;
			}
		}
	}

	return { objects, objectPositions, trailer, streamSpans };
}

/** Parses top-level key -> raw value token pairs from a `<< ... >>` dictionary. */
function parsePdfDict(dictStr: string): Map<string, string> {
	const map = new Map<string, string>();
	const trimmed = dictStr.trim();
	if (!trimmed.startsWith('<<')) return map;
	const inner = trimmed.endsWith('>>') ? trimmed.slice(2, -2) : trimmed.slice(2);
	let i = 0;

	const skipWs = (): void => {
		while (i < inner.length) {
			const ch = inner[i]!;
			if (ch === '%') {
				const nl = inner.indexOf('\n', i);
				i = nl === -1 ? inner.length : nl + 1;
			} else if (/\s/.test(ch)) {
				i += 1;
			} else {
				break;
			}
		}
	};

	const readName = (): string => {
		if (inner[i] !== '/') return '';
		i += 1;
		const start = i;
		while (i < inner.length && !/[\s/<>()[\]{}%]/.test(inner[i]!)) {
			i += 1;
		}
		return inner.slice(start, i);
	};

	while (i < inner.length) {
		skipWs();
		if (i >= inner.length) break;
		if (inner[i] !== '/') {
			i += 1;
			continue;
		}
		const key = readName();
		skipWs();
		if (!key || i >= inner.length) break;

		const ch = inner[i]!;
		let rawVal = '';
		if (ch === '(') {
			const lit = decodePdfLiteralString(inner, i);
			rawVal = inner.slice(i, lit.nextIndex);
			i = lit.nextIndex;
		} else if (ch === '<' && inner[i + 1] === '<') {
			const sub = extractBalancedDict(inner, i);
			if (sub) {
				rawVal = sub.text;
				i = sub.nextIndex;
			} else {
				i += 2;
			}
		} else if (ch === '<') {
			const hex = decodePdfHexString(inner, i);
			rawVal = inner.slice(i, hex.nextIndex);
			i = hex.nextIndex;
		} else if (ch === '[') {
			const arr = extractBalancedArray(inner, i);
			if (arr) {
				rawVal = arr.text;
				i = arr.nextIndex;
			} else {
				i += 1;
			}
		} else if (ch === '/') {
			const nameStart = i;
			readName();
			rawVal = inner.slice(nameStart, i);
		} else {
			const start = i;
			while (i < inner.length && !/[\s/<>()[\]{}%]/.test(inner[i]!)) {
				i += 1;
			}
			const tok1 = inner.slice(start, i);
			const saved = i;
			skipWs();
			if (/^\d+$/.test(tok1) && i < inner.length && /^\d/.test(inner[i]!)) {
				const genStart = i;
				while (i < inner.length && /\d/.test(inner[i]!)) i += 1;
				const tok2 = inner.slice(genStart, i);
				skipWs();
				if (inner[i] === 'R' && (i + 1 >= inner.length || /[\s/<>()[\]{}%]/.test(inner[i + 1]!))) {
					i += 1;
					rawVal = `${tok1} ${tok2} R`;
				} else {
					rawVal = tok1;
					i = saved;
				}
			} else {
				rawVal = tok1;
				i = saved;
			}
		}
		map.set(key, rawVal.trim());
	}

	return map;
}

function parseIndirectRef(token: string | undefined): number | null {
	if (!token) return null;
	const m = /^(\d+)\s+\d+\s+R$/.exec(token.trim());
	return m ? Number.parseInt(m[1]!, 10) : null;
}

function resolveRawValue(token: string | undefined, objects: Map<number, string>, depth = 0): string {
	if (!token || depth > MAX_OBJECT_TRAVERSAL_DEPTH) return '';
	const ref = parseIndirectRef(token);
	if (ref !== null) {
		const body = objects.get(ref);
		if (!body) return '';
		return resolveRawValue(body, objects, depth + 1);
	}
	return token.trim();
}

function resolvePdfString(token: string | undefined, objects: Map<number, string>): string {
	const raw = resolveRawValue(token, objects);
	if (!raw) return '';
	if (raw.startsWith('(')) {
		return decodePdfLiteralString(raw, 0).value;
	}
	if (raw.startsWith('<') && !raw.startsWith('<<')) {
		return decodePdfHexString(raw, 0).value;
	}
	return '';
}

function parseNumberArray(raw: string): number[] {
	const trimmed = raw.trim();
	if (!trimmed.startsWith('[')) return [];
	const inner = trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed.slice(1);
	const nums: number[] = [];
	const matches = inner.match(/[+-]?(?:\d+(?:\.\d*)?|\.\d+)/g);
	if (!matches) return [];
	for (const m of matches) {
		const n = Number.parseFloat(m);
		if (Number.isFinite(n)) nums.push(n);
	}
	return nums;
}

/** Decompresses a FlateDecode byte slice using standard Web DecompressionStream (desktop + mobile). */
async function inflateBytes(compressed: Uint8Array): Promise<Uint8Array | null> {
	if (typeof DecompressionStream === 'undefined') return null;
	for (const format of ['deflate', 'deflate-raw'] as const) {
		try {
			const ds = new DecompressionStream(format);
			const writer = ds.writable.getWriter();
			const copy = new Uint8Array(compressed.byteLength);
			copy.set(compressed);
			const writePromise = writer.write(copy).then(() => writer.close()).catch(() => undefined);
			const reader = ds.readable.getReader();
			const chunks: Uint8Array[] = [];
			let total = 0;
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				if (value) {
					chunks.push(value);
					total += value.byteLength;
				}
			}
			await writePromise;
			const out = new Uint8Array(total);
			let offset = 0;
			for (const chunk of chunks) {
				out.set(chunk, offset);
				offset += chunk.byteLength;
			}
			return out;
		} catch {
			// Try next deflate format
		}
	}
	return null;
}

/** Extracts objects stored inside PDF 1.5+ /ObjStm streams into the objects map. */
async function expandObjectStreams(
	bytes: Uint8Array,
	map: PdfObjectMap,
): Promise<void> {
	for (const span of map.streamSpans) {
		const dict = parsePdfDict(span.dictStr);
		if (dict.get('Type') !== '/ObjStm') continue;

		const n = Number.parseInt(resolveRawValue(dict.get('N'), map.objects), 10);
		const first = Number.parseInt(resolveRawValue(dict.get('First'), map.objects), 10);
		if (!Number.isFinite(n) || n <= 0 || !Number.isFinite(first) || first < 0) continue;

		let rawBytes = bytes.subarray(span.dataStart, span.dataEnd);
		const filter = dict.get('Filter') ?? '';
		if (filter.includes('FlateDecode')) {
			const inflated = await inflateBytes(rawBytes);
			if (!inflated) continue;
			rawBytes = inflated;
		}

		const content = bytesToLatin1(rawBytes);
		const headerNums = content.slice(0, first).match(/\d+/g);
		if (!headerNums || headerNums.length < n * 2) continue;

		const entries: { objNum: number; offset: number }[] = [];
		for (let i = 0; i < n; i += 1) {
			entries.push({
				objNum: Number.parseInt(headerNums[i * 2]!, 10),
				offset: Number.parseInt(headerNums[i * 2 + 1]!, 10),
			});
		}

		for (let i = 0; i < entries.length; i += 1) {
			const cur = entries[i]!;
			const next = entries[i + 1];
			const start = first + cur.offset;
			const end = next ? first + next.offset : content.length;
			if (start >= 0 && start <= end && end <= content.length) {
				const body = content.slice(start, end).trim();
				const prevPos = map.objectPositions.get(cur.objNum) ?? -1;
				if (body.length > 0 && span.dataStart >= prevPos) {
					map.objects.set(cur.objNum, body);
					map.objectPositions.set(cur.objNum, span.dataStart);
				}
			}
		}
	}
}

function extractPageDictsInOrder(objects: Map<number, string>, trailer: string): Map<string, string>[] {
	const pages: Map<string, string>[] = [];
	const visited = new Set<number>();

	const walkNode = (objNum: number, depth: number): void => {
		if (visited.has(objNum) || depth > MAX_OBJECT_TRAVERSAL_DEPTH) return;
		visited.add(objNum);
		const body = objects.get(objNum);
		if (!body) return;
		const dictStart = body.indexOf('<<');
		if (dictStart === -1) return;
		const extracted = extractBalancedDict(body, dictStart);
		if (!extracted) return;
		const dict = parsePdfDict(extracted.text);
		const type = dict.get('Type');
		if (type === '/Page') {
			pages.push(dict);
			return;
		}
		if (type === '/Pages' || dict.has('Kids')) {
			const kidsRaw = resolveRawValue(dict.get('Kids'), objects);
			const refPattern = /(\d+)\s+\d+\s+R/g;
			let m: RegExpExecArray | null = refPattern.exec(kidsRaw);
			while (m !== null) {
				walkNode(Number.parseInt(m[1]!, 10), depth + 1);
				m = refPattern.exec(kidsRaw);
			}
		}
	};

	if (trailer) {
		const trailerDict = parsePdfDict(trailer);
		const rootRef = parseIndirectRef(trailerDict.get('Root'));
		if (rootRef !== null) {
			const rootBody = objects.get(rootRef) ?? '';
			const rootDictStart = rootBody.indexOf('<<');
			if (rootDictStart !== -1) {
				const rootExt = extractBalancedDict(rootBody, rootDictStart);
				if (rootExt) {
					const rootDict = parsePdfDict(rootExt.text);
					const pagesRef = parseIndirectRef(rootDict.get('Pages'));
					if (pagesRef !== null) {
						walkNode(pagesRef, 0);
					}
				}
			}
		}
	}

	if (pages.length === 0) {
		for (const body of objects.values()) {
			const dictStart = body.indexOf('<<');
			if (dictStart === -1) continue;
			const ext = extractBalancedDict(body, dictStart);
			if (!ext) continue;
			const dict = parsePdfDict(ext.text);
			if (dict.get('Type') === '/Catalog') {
				const pagesRef = parseIndirectRef(dict.get('Pages'));
				if (pagesRef !== null) {
					walkNode(pagesRef, 0);
					if (pages.length > 0) break;
				}
			}
		}
	}

	if (pages.length === 0) {
		for (const body of objects.values()) {
			const dictStart = body.indexOf('<<');
			if (dictStart === -1) continue;
			const ext = extractBalancedDict(body, dictStart);
			if (!ext) continue;
			const dict = parsePdfDict(ext.text);
			if (dict.get('Type') === '/Page') {
				pages.push(dict);
			}
		}
	}

	return pages;
}

function extractAnnotDictsFromArray(arrStr: string, objects: Map<number, string>): Map<string, string>[] {
	const results: Map<string, string>[] = [];
	const trimmed = arrStr.trim();
	if (!trimmed.startsWith('[')) return results;
	const inner = trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed.slice(1);
	let i = 0;

	while (i < inner.length) {
		while (i < inner.length && /\s/.test(inner[i]!)) i += 1;
		if (i >= inner.length) break;

		if (inner[i] === '<' && inner[i + 1] === '<') {
			const sub = extractBalancedDict(inner, i);
			if (sub) {
				results.push(parsePdfDict(sub.text));
				i = sub.nextIndex;
				continue;
			}
		}

		const rest = inner.slice(i);
		const refMatch = /^(\d+)\s+\d+\s+R\b/.exec(rest);
		if (refMatch) {
			const objNum = Number.parseInt(refMatch[1]!, 10);
			const body = objects.get(objNum);
			if (body) {
				const dictStart = body.indexOf('<<');
				if (dictStart !== -1) {
					const ext = extractBalancedDict(body, dictStart);
					if (ext) {
						results.push(parsePdfDict(ext.text));
					}
				}
			}
			i += refMatch[0].length;
			continue;
		}

		i += 1;
	}

	return results;
}

function extractMetadata(objects: Map<number, string>, trailer: string): PdfDocumentMetadata {
	const empty: PdfDocumentMetadata = {
		title: '',
		author: '',
		subject: '',
		keywords: [],
		year: '',
		creationDate: '',
		producer: '',
	};

	let infoDict: Map<string, string> | null = null;
	if (trailer) {
		const trailerDict = parsePdfDict(trailer);
		const infoToken = trailerDict.get('Info');
		if (infoToken) {
			const resolved = resolveRawValue(infoToken, objects);
			const dictStart = resolved.indexOf('<<');
			if (dictStart !== -1) {
				const ext = extractBalancedDict(resolved, dictStart);
				if (ext) infoDict = parsePdfDict(ext.text);
			}
		}
	}

	if (!infoDict) {
		// Fallback: scan objects for an /Info-like dictionary, skipping outline/bookmark entries (/Parent, /Dest, /Next)
		for (const body of objects.values()) {
			const dictStart = body.indexOf('<<');
			if (dictStart === -1) continue;
			const ext = extractBalancedDict(body, dictStart);
			if (!ext) continue;
			const d = parsePdfDict(ext.text);
			if (
				!d.has('Type') &&
				!d.has('Parent') &&
				!d.has('Dest') &&
				!d.has('Next') &&
				(d.has('Title') || d.has('Author') || d.has('Keywords'))
			) {
				infoDict = d;
				break;
			}
		}
	}

	if (!infoDict) return empty;

	const title = resolvePdfString(infoDict.get('Title'), objects).trim();
	const author = resolvePdfString(infoDict.get('Author'), objects).trim();
	const subject = resolvePdfString(infoDict.get('Subject'), objects).trim();
	const rawKeywords = resolvePdfString(infoDict.get('Keywords'), objects).trim();
	const keywords = rawKeywords
		? rawKeywords
				.split(/[;,]/)
				.map((k) => k.trim())
				.filter((k) => k.length > 0)
		: [];
	const creationDate = parsePdfDate(resolvePdfString(infoDict.get('CreationDate'), objects));
	const year = creationDate ? creationDate.slice(0, 4) : '';
	const producer = resolvePdfString(infoDict.get('Producer'), objects).trim();

	return { title, author, subject, keywords, year, creationDate, producer };
}

function finalizeParsedDocument(map: PdfObjectMap, filePath: string): ParsedPdfDocument {
	if (map.trailer) {
		const trailerDict = parsePdfDict(map.trailer);
		if (trailerDict.has('Encrypt')) {
			throw new Error('Encrypted PDFs are not supported. Remove password protection before extracting highlights.');
		}
	}

	const pageDicts = extractPageDictsInOrder(map.objects, map.trailer);
	const metadata = extractMetadata(map.objects, map.trailer);
	const annotations: PdfAnnotation[] = [];

	for (let pageIdx = 0; pageIdx < pageDicts.length; pageIdx += 1) {
		const pageNum = pageIdx + 1;
		const pageDict = pageDicts[pageIdx]!;
		const annotsToken = pageDict.get('Annots');
		if (!annotsToken) continue;

		const annotsRaw = resolveRawValue(annotsToken, map.objects);
		const annotDicts = extractAnnotDictsFromArray(annotsRaw, map.objects);
		const pageAnnotations: PdfAnnotation[] = [];
		const seenIds = new Map<string, number>();

		for (const annot of annotDicts) {
			const rawSubtype = (annot.get('Subtype') ?? '').replace(/^\//, '');
			if (!SUPPORTED_SUBTYPES.has(rawSubtype)) continue;
			const subtype = rawSubtype as PdfAnnotationSubtype;

			let text = resolvePdfString(annot.get('Contents'), map.objects).trim();
			if (!text && annot.has('RC')) {
				text = stripRichTextTags(resolvePdfString(annot.get('RC'), map.objects));
			}
			if (!text && annot.has('Subj')) {
				const subj = resolvePdfString(annot.get('Subj'), map.objects).trim();
				if (subj && subj.toLowerCase() !== rawSubtype.toLowerCase()) {
					text = subj;
				}
			}
			if (!text) {
				text = `[${subtype} on page ${pageNum}]`;
			}

			const nm = resolvePdfString(annot.get('NM'), map.objects).trim();
			const author = resolvePdfString(annot.get('T'), map.objects).trim();
			const rawDate =
				resolvePdfString(annot.get('M'), map.objects) ||
				resolvePdfString(annot.get('CreationDate'), map.objects);
			const date = parsePdfDate(rawDate);

			const colorRaw = resolveRawValue(annot.get('C'), map.objects);
			const colorRgb = colorRaw ? normalizePdfColor(parseNumberArray(colorRaw)) : null;

			const rectRaw = resolveRawValue(annot.get('Rect'), map.objects);
			const rectNums = rectRaw ? parseNumberArray(rectRaw) : [];
			const rect: [number, number, number, number] | null =
				rectNums.length >= 4 ? [rectNums[0]!, rectNums[1]!, rectNums[2]!, rectNums[3]!] : null;

			const baseId = makeAnnotationId(pageNum, subtype, text, rect, nm);
			const count = (seenIds.get(baseId) ?? 0) + 1;
			seenIds.set(baseId, count);
			const id = count === 1 ? baseId : `${baseId}-${count}`;

			pageAnnotations.push({
				id,
				page: pageNum,
				subtype,
				text,
				author,
				date,
				colorRgb,
				rect,
			});
		}

		// Strict weak-ordering reading order: quantized top-to-bottom bands (descending Y), then left-to-right (ascending X)
		pageAnnotations.sort((a, b) => {
			const ay = a.rect ? Math.round(Math.max(a.rect[1], a.rect[3]) / 6) : -Infinity;
			const by = b.rect ? Math.round(Math.max(b.rect[1], b.rect[3]) / 6) : -Infinity;
			if (by !== ay) return by - ay;
			const ax = a.rect ? Math.min(a.rect[0], a.rect[2]) : 0;
			const bx = b.rect ? Math.min(b.rect[0], b.rect[2]) : 0;
			return ax - bx;
		});

		annotations.push(...pageAnnotations);
	}

	return {
		filePath,
		pageCount: pageDicts.length,
		metadata,
		annotations,
	};
}

/**
 * Synchronously parses embedded PDF annotations and `/Info` metadata from uncompressed PDF bytes.
 */
export function parsePdfAnnotations(bytes: Uint8Array, filePath: string): ParsedPdfDocument {
	const pdfText = bytesToLatin1(bytes);
	const map = indexPdfObjects(pdfText);
	return finalizeParsedDocument(map, filePath);
}

/**
 * Asynchronously parses embedded PDF annotations and `/Info` metadata, including PDF 1.5+
 * Flate-compressed `/ObjStm` object streams and `/XRef` cross-reference streams.
 */
export async function parsePdfAnnotationsAsync(bytes: Uint8Array, filePath: string): Promise<ParsedPdfDocument> {
	const pdfText = bytesToLatin1(bytes);
	const map = indexPdfObjects(pdfText);
	await expandObjectStreams(bytes, map);
	return finalizeParsedDocument(map, filePath);
}

/**
 * Helper for tests and in-memory demos: builds a valid standards-compliant PDF 1.4 binary buffer
 * containing the specified metadata and per-page annotations.
 */
export interface SamplePdfAnnotationSpec {
	page: number;
	subtype: PdfAnnotationSubtype;
	text: string;
	nm?: string;
	author?: string;
	date?: string;
	colorRgb?: [number, number, number];
	rect?: [number, number, number, number];
	encodeAsUtf16Hex?: boolean;
}

export interface SamplePdfSpec {
	pageCount: number;
	metadata?: Partial<PdfDocumentMetadata>;
	annotations: SamplePdfAnnotationSpec[];
}

function escapePdfLiteral(text: string): string {
	return text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)').replace(/\r?\n/g, '\\n');
}

function encodeUtf16BeHex(text: string): string {
	let hex = 'FEFF';
	for (let i = 0; i < text.length; i += 1) {
		hex += text.charCodeAt(i).toString(16).toUpperCase().padStart(4, '0');
	}
	return `<${hex}>`;
}

export function buildSamplePdfBytes(spec: SamplePdfSpec): Uint8Array {
	const pageCount = Math.max(1, spec.pageCount);
	const objects: { num: number; body: string }[] = [];
	let nextNum = 1;

	const catalogNum = nextNum++;
	const pagesNum = nextNum++;
	const pageNums: number[] = [];
	const annotNumsByPage = new Map<number, number[]>();

	for (let p = 1; p <= pageCount; p += 1) {
		pageNums.push(nextNum++);
		annotNumsByPage.set(p, []);
	}

	const annotEntries: { num: number; body: string }[] = [];
	for (const a of spec.annotations) {
		const page = Math.max(1, Math.min(pageCount, a.page));
		const num = nextNum++;
		annotNumsByPage.get(page)!.push(num);
		const contentsToken = a.encodeAsUtf16Hex ? encodeUtf16BeHex(a.text) : `(${escapePdfLiteral(a.text)})`;
		const parts: string[] = [
			'/Type /Annot',
			`/Subtype /${a.subtype}`,
			`/Contents ${contentsToken}`,
		];
		if (a.nm) parts.push(`/NM (${escapePdfLiteral(a.nm)})`);
		if (a.author) parts.push(`/T (${escapePdfLiteral(a.author)})`);
		if (a.date) parts.push(`/M (D:${a.date.replace(/-/g, '')}120000Z)`);
		if (a.colorRgb) parts.push(`/C [${a.colorRgb.join(' ')}]`);
		if (a.rect) parts.push(`/Rect [${a.rect.join(' ')}]`);
		annotEntries.push({ num, body: `<< ${parts.join(' ')} >>` });
	}

	let infoNum: number | null = null;
	if (spec.metadata) {
		const m = spec.metadata;
		const infoParts: string[] = [];
		if (m.title) infoParts.push(`/Title (${escapePdfLiteral(m.title)})`);
		if (m.author) infoParts.push(`/Author (${escapePdfLiteral(m.author)})`);
		if (m.subject) infoParts.push(`/Subject (${escapePdfLiteral(m.subject)})`);
		if (m.keywords && m.keywords.length > 0) {
			infoParts.push(`/Keywords (${escapePdfLiteral(m.keywords.join(', '))})`);
		}
		if (m.creationDate) {
			infoParts.push(`/CreationDate (D:${m.creationDate.replace(/-/g, '')}090000Z)`);
		} else if (m.year) {
			infoParts.push(`/CreationDate (D:${m.year}0101090000Z)`);
		}
		if (m.producer) infoParts.push(`/Producer (${escapePdfLiteral(m.producer)})`);
		if (infoParts.length > 0) {
			infoNum = nextNum++;
			objects.push({ num: infoNum, body: `<< ${infoParts.join(' ')} >>` });
		}
	}

	objects.push({ num: catalogNum, body: `<< /Type /Catalog /Pages ${pagesNum} 0 R >>` });
	objects.push({
		num: pagesNum,
		body: `<< /Type /Pages /Count ${pageCount} /Kids [${pageNums.map((n) => `${n} 0 R`).join(' ')}] >>`,
	});

	for (let p = 1; p <= pageCount; p += 1) {
		const pNum = pageNums[p - 1]!;
		const aNums = annotNumsByPage.get(p) ?? [];
		const annotsClause = aNums.length > 0 ? ` /Annots [${aNums.map((n) => `${n} 0 R`).join(' ')}]` : '';
		objects.push({
			num: pNum,
			body: `<< /Type /Page /Parent ${pagesNum} 0 R /MediaBox [0 0 612 792]${annotsClause} >>`,
		});
	}

	objects.push(...annotEntries);
	objects.sort((a, b) => a.num - b.num);

	let pdf = '%PDF-1.4\n';
	const offsets = new Map<number, number>();
	for (const obj of objects) {
		offsets.set(obj.num, pdf.length);
		pdf += `${obj.num} 0 obj\n${obj.body}\nendobj\n`;
	}

	const xrefOffset = pdf.length;
	const maxObj = objects.length > 0 ? objects[objects.length - 1]!.num : 0;
	pdf += `xref\n0 ${maxObj + 1}\n0000000000 65535 f \n`;
	for (let n = 1; n <= maxObj; n += 1) {
		const off = offsets.get(n) ?? 0;
		pdf += `${String(off).padStart(10, '0')} 00000 n \n`;
	}
	const infoClause = infoNum !== null ? ` /Info ${infoNum} 0 R` : '';
	pdf += `trailer\n<< /Size ${maxObj + 1} /Root ${catalogNum} 0 R${infoClause} >>\nstartxref\n${xrefOffset}\n%%EOF\n`;

	const bytes = new Uint8Array(pdf.length);
	for (let i = 0; i < pdf.length; i += 1) {
		bytes[i] = pdf.charCodeAt(i) & 0xff;
	}
	return bytes;
}
