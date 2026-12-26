const test = require("node:test");
const assert = require("node:assert");

const { redactUrl, REDACTED } = require("../object/redact.js");

test("removes the Telegram bot token from the path", () => {
	const url = "https://api.telegram.org/bot123456:AAHqwertyuiop/getUpdates";
	const result = redactUrl(url);

	assert.ok(!result.includes("AAHqwertyuiop"), "the token must not survive");
	assert.ok(result.includes("getUpdates"), "the method name is not a secret");
	assert.strictEqual(result, `https://api.telegram.org/bot${REDACTED}/getUpdates`);
});

test("removes a redemption code from the query string", () => {
	const url = "https://sg-hkrpg-api.hoyoverse.com/api?uid=1&cdkey=SECRETCODE&lang=en";
	const result = redactUrl(url);

	assert.ok(!result.includes("SECRETCODE"));
	assert.ok(result.includes("uid=1"), "non-secret params are left alone");
	assert.ok(result.includes("lang=en"));
});

test("redacts token-ish params regardless of case", () => {
	const result = redactUrl("https://example.com/a?Access_Token=abc&x=1");
	assert.ok(!result.includes("abc"));
	assert.ok(result.includes("x=1"));
});

test("leaves a clean url untouched", () => {
	const url = "https://sg-hkrpg-api.hoyoverse.com/common/apicdkey/api/x?uid=7&region=eur";
	assert.strictEqual(redactUrl(url), url);
});

test("handles null and empty input without throwing", () => {
	assert.strictEqual(redactUrl(null), null);
	assert.strictEqual(redactUrl(""), "");
	assert.strictEqual(redactUrl(undefined), undefined);
});

test("does not throw on a malformed url", () => {
	assert.strictEqual(typeof redactUrl("not a url at all ?cdkey=x"), "string");
});

test("a URL inside a longer text is redacted and the text after it survives", () => {
	// The shape of a got ParseError's stack: the URL is quoted inside the message.
	const text = "ParseError: Unexpected token '<' in \"https://sg-hkrpg-api.hoyoverse.com/api?uid=1&cdkey=SECRETCODE\"\n    at parseBody (file:///app/node_modules/got/dist/source/core/response.js:26:15)";
	const result = redactUrl(text);

	assert.ok(!result.includes("SECRETCODE"));
	assert.ok(result.includes(`cdkey=${REDACTED}"`), "the closing quote is kept");
	assert.ok(result.includes("at parseBody (file:///app/node_modules/got"), "the stack after the URL survives");
});

test("a Telegram token inside a quoted URL is redacted", () => {
	const text = "in \"https://api.telegram.org/bot123456:AAHqwertyuiop/getUpdates\"";
	assert.strictEqual(redactUrl(text), `in "https://api.telegram.org/bot${REDACTED}/getUpdates"`);
});

test("removes an Uptime Kuma push token from the path and keeps the status", () => {
	const url = "http://uptime-kuma.railway.internal:3001/api/push/FixturePushToken01?status=up&msg=OK&ping=";
	const result = redactUrl(url);

	assert.ok(!result.includes("FixturePushToken01"));
	assert.strictEqual(result, `http://uptime-kuma.railway.internal:3001/api/push/${REDACTED}?status=up&msg=OK&ping=`);
});

test("a malformed escape in a parameter name does not throw", () => {
	assert.strictEqual(redactUrl("https://example.com/a?%E0=1&cdkey=SECRET"), `https://example.com/a?%E0=1&cdkey=${REDACTED}`);
});
