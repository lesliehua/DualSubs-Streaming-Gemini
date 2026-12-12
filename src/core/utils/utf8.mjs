/**
 * Pure-JS exact UTF-8 byte length calculation (works in Shadowrocket JSC & Node.js
 * without relying on TextEncoder or Buffer availability).
 */
export function utf8ByteLength(str) {
	if (typeof str !== "string") return 0;
	let bytes = 0;
	for (let i = 0; i < str.length; i++) {
		const code = str.charCodeAt(i);
		if (code < 0x80) {
			bytes += 1;
		} else if (code < 0x800) {
			bytes += 2;
		} else if (code >= 0xd800 && code <= 0xdbff) {
			// High surrogate pair (4 UTF-8 bytes total for pair)
			bytes += 4;
			i += 1;
		} else {
			bytes += 3;
		}
	}
	return bytes;
}

/**
 * Case-insensitive header lookup & mutation helpers.
 */
export function getHeader(headers, name) {
	if (!headers || typeof headers !== "object") return undefined;
	const target = name.toLowerCase();
	for (const key of Object.keys(headers)) {
		if (key.toLowerCase() === target) return headers[key];
	}
	return undefined;
}

export function setHeader(headers, name, value) {
	const out = { ...(headers || {}) };
	const target = name.toLowerCase();
	for (const key of Object.keys(out)) {
		if (key.toLowerCase() === target) delete out[key];
	}
	out[name] = value;
	return out;
}

export function deleteHeader(headers, name) {
	const out = { ...(headers || {}) };
	const target = name.toLowerCase();
	for (const key of Object.keys(out)) {
		if (key.toLowerCase() === target) delete out[key];
	}
	return out;
}

/**
 * Rebuild HTTP response headers after modifying response body.
 * Crucial for AppleCoreMedia HTTP 206 Partial Content responses:
 * ensures Content-Length and Content-Range match the exact UTF-8 byte length
 * of the translated subtitle fragment.
 */
export function buildUpdatedHeaders(origHeaders, status, newBody) {
	const newByteLen = utf8ByteLength(newBody);
	let headers = { ...(origHeaders || {}) };

	// Remove transfer/encoding headers that could conflict with modified plaintext body
	headers = deleteHeader(headers, "Content-Encoding");
	headers = deleteHeader(headers, "Transfer-Encoding");
	headers = deleteHeader(headers, "ETag");
	headers = setHeader(headers, "Content-Length", String(newByteLen));

	const origContentRange = getHeader(origHeaders, "Content-Range");
	if (Number(status) === 206 && origContentRange) {
		const m = String(origContentRange).match(/^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i);
		if (m) {
			const start = Number(m[1]);
			const origTotal = m[3] === "*" ? 0 : Number(m[3]);
			const newEnd = start + Math.max(0, newByteLen - 1);
			const newTotal = m[3] === "*" ? "*" : String(Math.max(origTotal, newEnd + 1));
			headers = setHeader(headers, "Content-Range", `bytes ${start}-${newEnd}/${newTotal}`);
		}
	}

	return headers;
}
