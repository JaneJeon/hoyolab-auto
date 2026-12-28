const test = require("node:test");
const assert = require("node:assert");
const util = require("node:util");

const { EventEmitter } = require("node:events");

const { describeFailure, describeStartupFailure, installFailureHandlers } = require("../object/startup-failure.js");
const ProjectError = require("../object/error.js");

// Every value here is made up.
const FAKE_COOKIE = "ltoken_v2=FIXTURE-LTOKEN; ltuid_v2=100000001; cookie_token_v2=FIXTURE-REDEEM-TOKEN";

// The shape of a got RequestError: the request options, headers included, are
// an own property of the error.
const requestError = () => {
	const e = new Error("getaddrinfo EAI_AGAIN bbs-api-os.hoyolab.com");
	e.name = "RequestError";
	e.code = "EAI_AGAIN";
	e.options = {
		url: "https://bbs-api-os.hoyolab.com/game_record/card/wapi/getGameRecordCard?uid=100000001",
		headers: { Cookie: FAKE_COOKIE }
	};
	return e;
};

test("control: Node's default crash report of a request error prints the cookie", () => {
	assert.ok(util.inspect(requestError()).includes("FIXTURE-LTOKEN"));
});

test("a failed login request is described without its cookie", () => {
	const line = describeStartupFailure(requestError());

	assert.match(line, /^Startup failed: RequestError: getaddrinfo EAI_AGAIN/);
	assert.doesNotMatch(line, /FIXTURE-LTOKEN|FIXTURE-REDEEM-TOKEN|Cookie/);
});

test("the project's error keeps its message and args, which carry response data, not the cookie", () => {
	const e = new ProjectError({ message: "Failed to login to Honkai: Star Rail account", args: { retcode: -100, message: "fixture" } });

	const line = describeStartupFailure(e);

	assert.match(line, /Failed to login to Honkai: Star Rail account/);
	assert.match(line, /"retcode":-100/);
});

test("secrets in a URL inside the message are redacted", () => {
	const e = new Error("Unexpected token in JSON in \"https://example.invalid/redeem?uid=1&cdkey=FIXTURECODE\"");

	assert.doesNotMatch(describeStartupFailure(e), /FIXTURECODE/);
});

test("a thrown non-Error value is described by its type alone", () => {
	const line = describeStartupFailure({ headers: { Cookie: FAKE_COOKIE } });

	assert.strictEqual(line, "Startup failed: a non-Error value of type object was thrown");
});

// The shape of a got ParseError after a 2xx reply that is not JSON: got puts the
// full request URL in the message, so the stack carries the bot token.
const FAKE_BOT_TOKEN = "123456:FIXTURE-BOT-TOKEN";
const parseError = () => {
	const e = new Error(`Unexpected token '<', "<html>" is not valid JSON in "https://api.telegram.org/bot${FAKE_BOT_TOKEN}/getUpdates"`);
	e.name = "ParseError";
	e.code = "ERR_BODY_PARSE_FAILURE";
	return e;
};

const recordingLogger = () => {
	const lines = [];
	return { lines, error: (tag, message) => lines.push(`${tag} ${message}`) };
};

test("control: a got ParseError's stack carries the full URL, bot token included", () => {
	assert.ok(parseError().stack.includes(FAKE_BOT_TOKEN));
});

test("an unhandled rejection is logged with its stack, without the bot token", () => {
	const target = new EventEmitter();
	const logger = recordingLogger();
	installFailureHandlers(target, logger);

	target.emit("unhandledRejection", parseError());

	assert.strictEqual(logger.lines.length, 1);
	assert.match(logger.lines[0], /^Client Unhandled promise rejection: ParseError: Unexpected token/);
	assert.match(logger.lines[0], /api\.telegram\.org\/bot<redacted>\/getUpdates/);
	assert.ok(!logger.lines[0].includes(FAKE_BOT_TOKEN));
});

test("an uncaught exception is logged with its stack, without the bot token or the cookie", () => {
	const target = new EventEmitter();
	const logger = recordingLogger();
	installFailureHandlers(target, logger);

	target.emit("uncaughtException", parseError());
	target.emit("uncaughtException", requestError());

	assert.strictEqual(logger.lines.length, 2);
	assert.match(logger.lines[0], /^Client Uncaught exception: ParseError/);
	assert.match(logger.lines[1], /^Client Uncaught exception: RequestError: getaddrinfo EAI_AGAIN/);
	assert.ok(logger.lines.every(line => !line.includes(FAKE_BOT_TOKEN) && !line.includes("FIXTURE-LTOKEN")));
});

test("a native TypeError from a broken cron is still logged in full", () => {
	const target = new EventEmitter();
	const logger = recordingLogger();
	installFailureHandlers(target, logger);

	target.emit("unhandledRejection", new TypeError("Cannot read properties of undefined (reading 'uid')"));

	assert.match(logger.lines[0], /TypeError: Cannot read properties of undefined \(reading 'uid'\)\n\s+at /);
});

test("a rejection with a value that is not an Error is described by its type alone", () => {
	assert.strictEqual(
		describeFailure("Unhandled promise rejection", { headers: { Cookie: FAKE_COOKIE } }),
		"Unhandled promise rejection: a non-Error value of type object was thrown"
	);
});
