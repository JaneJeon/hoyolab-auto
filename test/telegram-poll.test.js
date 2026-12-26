const test = require("node:test");
const assert = require("node:assert");

const Telegram = require("../platforms/telegram.js");
const ProjectError = require("../object/error.js");

// Every value here is made up.
const FAKE_BOT_TOKEN = "123456:FIXTURE-BOT-TOKEN";

const setup = (t) => {
	const timers = [];
	t.mock.method(global, "setInterval", (fn) => {
		timers.push(fn);
		return 0;
	});

	const lines = [];
	const record = level => (tag, message) => lines.push(`${level} ${tag} ${message}`);
	global.app = {
		Error: ProjectError,
		Logger: { info: record("info"), warn: record("warn"), error: record("error"), debug: record("debug") }
	};

	const bot = new Telegram({ id: 2, chatId: 987, token: FAKE_BOT_TOKEN, notificationClasses: ["Receipt"]});
	return { bot, lines, timers };
};

const telegramFailure = () => new ProjectError({
	message: "Failed to get telegram updates",
	args: { statusCode: 502, statusMessage: "Bad Gateway", body: { ok: false, description: "fixture" } }
});

test.afterEach(() => {
	delete global.app;
});

test("the timer polls through poll(), so a failed poll is never an unhandled rejection", async (t) => {
	const { bot, timers } = setup(t);
	bot.connect = async () => {
		throw telegramFailure();
	};

	let unhandled = 0;
	const onUnhandled = () => {
		unhandled += 1;
	};
	process.on("unhandledRejection", onUnhandled);
	try {
		assert.strictEqual(timers.length, 1);
		await timers[0]();
		await new Promise(resolve => setImmediate(resolve));
	}
	finally {
		process.off("unhandledRejection", onUnhandled);
	}

	assert.strictEqual(unhandled, 0);
});

test("an outage is two lines: a warning at the first failure, and the count when polling works again", async (t) => {
	const { bot, lines } = setup(t);
	const outcomes = ["fail", "fail", "fail", "ok", "ok", "fail", "ok"];
	bot.connect = async () => {
		if (outcomes.shift() === "fail") {
			throw telegramFailure();
		}
	};

	for (let i = 0; i < 7; i++) {
		await bot.poll();
	}

	assert.deepStrictEqual(lines.map(line => line.split(" (")[0].split(" after")[0]), [
		"warn Telegram Polling for commands failed",
		"info Telegram Polling for commands works again",
		"warn Telegram Polling for commands failed",
		"info Telegram Polling for commands works again"
	]);
	assert.match(lines[0], /\(Error: Failed to get telegram updates\) \{"statusCode":502,"statusMessage":"Bad Gateway"/);
	assert.match(lines[1], /after 3 failed polls$/);
	assert.match(lines[3], /after 1 failed polls$/);
	assert.ok(!lines.some(line => line.startsWith("error ")), "no longer logged as an error every time");
});

test("a poll still running when the timer fires again is skipped, so two getUpdates never overlap", async (t) => {
	const { bot } = setup(t);
	let calls = 0;
	const pending = [];
	bot.connect = () => {
		calls += 1;
		return new Promise(resolve => pending.push(resolve));
	};

	const first = bot.poll();
	const second = bot.poll();
	await new Promise(resolve => setImmediate(resolve));
	assert.strictEqual(calls, 1, "the second poll did not start a request");

	for (const resolve of pending.splice(0)) {
		resolve();
	}
	await Promise.all([first, second]);

	const third = bot.poll();
	assert.strictEqual(calls, 2, "the next poll runs once the first has finished");
	for (const resolve of pending.splice(0)) {
		resolve();
	}
	await third;
});

test("a failure whose message carries the request URL does not put the bot token in the log", async (t) => {
	const { bot, lines } = setup(t);
	bot.connect = async () => {
		const e = new Error(`Unexpected token '<', "<html>" is not valid JSON in "https://api.telegram.org/bot${FAKE_BOT_TOKEN}/getUpdates"`);
		e.name = "ParseError";
		throw e;
	};

	await bot.poll();

	assert.strictEqual(lines.length, 1);
	assert.match(lines[0], /\/bot<redacted>\/getUpdates/);
	assert.ok(!lines[0].includes(FAKE_BOT_TOKEN));
});
