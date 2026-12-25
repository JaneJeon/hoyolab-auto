const test = require("node:test");
const assert = require("node:assert");
const util = require("node:util");

const { describeStartupFailure } = require("../object/startup-failure.js");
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
