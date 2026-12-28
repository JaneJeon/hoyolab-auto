/**
 * Strips credentials out of strings that are about to be logged.
 *
 * Request URLs carry secrets in this project: the Telegram bot token sits in the
 * path (`/bot<token>/getUpdates`), an Uptime Kuma push token sits in the path
 * (`/api/push/<token>`), and redemption codes sit in the `cdkey` query
 * parameter. Debug logging printed both verbatim.
 *
 * The input may be a URL on its own or a longer text with URLs in it, such as an
 * error message or a stack trace. A redacted value ends at whitespace or a
 * quote, so the text after the URL survives.
 */

const REDACTED = "<redacted>";

const PATH_PATTERNS = [
	// Telegram puts the bot token in the path segment itself.
	[/\/bot[^/\s"'<>]+/gi, `/bot${REDACTED}`],
	// So does an Uptime Kuma push URL. Anyone holding it can push "up" and
	// blind that monitor.
	[/\/api\/push\/[^/?#\s"'<>]+/gi, `/api/push/${REDACTED}`]
];

const SECRET_PARAMS = new Set([
	"cdkey",
	"token",
	"access_token",
	"refresh_token",
	"key",
	"api_key",
	"secret",
	"password",
	"cookie"
]);

const redactUrl = (url) => {
	if (typeof url !== "string" || url.length === 0) {
		return url;
	}

	let result = url;
	for (const [pattern, replacement] of PATH_PATTERNS) {
		result = result.replace(pattern, replacement);
	}

	// Rewriting query values by hand rather than via URL, because the input is
	// sometimes a partial or malformed URL and URL would throw on it.
	result = result.replace(/([?&])([^=&\s"'<>]+)=([^&#\s"'<>]*)/g, (match, prefix, rawKey) => {
		// A malformed escape must not make the redactor throw: it also runs
		// inside the process-level failure handlers.
		let key;
		try {
			key = decodeURIComponent(rawKey).toLowerCase();
		}
		catch {
			key = rawKey.toLowerCase();
		}
		if (!SECRET_PARAMS.has(key)) {
			return match;
		}

		return `${prefix}${rawKey}=${REDACTED}`;
	});

	return result;
};

module.exports = {
	REDACTED,
	redactUrl
};
