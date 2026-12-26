const test = require("node:test");
const assert = require("node:assert");
const http = require("node:http");

const globalGot = require("../gots/global/index.js");
const { describeFailure } = require("../object/startup-failure.js");

/**
 * The real got, against a server on 127.0.0.1 that answers 200 with an HTML
 * page, as a captive portal or a broken proxy in front of Telegram might. Nothing
 * leaves this machine. The token is made up.
 */
const FAKE_BOT_TOKEN = "123456:FIXTURE-BOT-TOKEN";

const withHtmlServer = async (fn) => {
	const server = http.createServer((_req, res) => {
		res.writeHead(200, { "content-type": "text/html" });
		res.end("<html>fixture proxy page</html>");
	});
	await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));

	try {
		return await fn(`http://127.0.0.1:${server.address().port}`);
	}
	finally {
		server.close();
	}
};

const loadGot = async () => (await import("got")).default;
const caught = promise => promise.then(() => null, e => e);

test.afterEach(() => {
	delete globalThis.app;
});

test("control: got puts the full request URL, bot token included, in a ParseError", async () => {
	const got = await loadGot();

	const err = await withHtmlServer(base => caught(got(`${base}/bot${FAKE_BOT_TOKEN}/getUpdates`, {
		method: "POST",
		json: { offset: 1 },
		responseType: "json",
		retry: { limit: 0 }
	})));

	assert.strictEqual(err?.name, "ParseError");
	assert.ok(err.message.includes(FAKE_BOT_TOKEN));
	assert.ok(err.stack.includes(FAKE_BOT_TOKEN));
});

test("through the shared hooks, the error that reaches the caller, its log lines and the crash handler line carry no token", async () => {
	const lines = [];
	const record = (tag, message) => lines.push(`${tag} ${typeof message === "string" ? message : JSON.stringify(message)}`);
	globalThis.app = {
		Config: { get: () => undefined },
		Logger: { error: record, debug: record }
	};
	const got = (await loadGot()).extend(globalGot.options());

	const err = await withHtmlServer(base => caught(got(`${base}/bot${FAKE_BOT_TOKEN}/getUpdates`, {
		method: "POST",
		json: { offset: 1 }
	})));

	assert.strictEqual(err?.name, "ParseError");
	assert.match(err.message, /\/bot<redacted>\/getUpdates/);
	assert.ok(!err.message.includes(FAKE_BOT_TOKEN), "message");
	assert.ok(!err.stack.includes(FAKE_BOT_TOKEN), "stack");
	assert.ok(lines.length > 0, "the hook logged the failure");
	assert.ok(lines.every(line => !line.includes(FAKE_BOT_TOKEN)), "hook log lines");

	const handlerLine = describeFailure("Unhandled promise rejection", err);
	// got's stack names the class it was built as, RequestError, before it
	// renames the error to ParseError.
	assert.match(handlerLine, /^Unhandled promise rejection: RequestError: Unexpected token .* in "http:\/\/127\.0\.0\.1:\d+\/bot<redacted>\/getUpdates"/);
	assert.ok(!handlerLine.includes(FAKE_BOT_TOKEN), "crash handler line");
});
