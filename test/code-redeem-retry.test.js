const test = require("node:test");
const assert = require("node:assert");
const crypto = require("node:crypto");
const path = require("node:path");

const HoyoLab = require("../hoyolab-modules/template.js");
const ProjectError = require("../object/error.js");

/**
 * Offline fixtures for code-redemption retry. Nothing here talks to HoYoverse:
 * app.Got is replaced by a scripted endpoint, the cache by an in-memory map that
 * plays the part of /app/data/cache.json, and the clock is set by each test.
 *
 * Every value below is made up. None of them is, or resembles, a real credential,
 * account or code.
 */

const UTILS = path.resolve(__dirname, "../crons/code-redeem/utils.js");
const GAME_MODULES = ["genshin", "starrail", "zenless", "honkai", "tot"]
	.map(name => path.resolve(__dirname, `../crons/code-redeem/${name}.js`));

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

const cookie = (token) => [
	"ltoken_v2=fixture-ltoken",
	"ltuid_v2=100000001",
	"ltmid_v2=fixture-mid",
	`cookie_token_v2=${token}`,
	"account_mid_v2=fixture-mid",
	"account_id_v2=100000001"
].join("; ");

const starrailAccount = (uid, token = "FIXTURE-REDEEM-TOKEN-A") => ({
	uid,
	region: "prod_official_usa",
	platform: "starrail",
	nickname: `Fixture ${uid}`,
	cookie: cookie(token),
	redeemCode: true
});

const zenlessAccount = (uid) => ({
	uid,
	region: "prod_gf_us",
	platform: "nap",
	nickname: `Fixture ${uid}`,
	cookie: cookie("FIXTURE-REDEEM-TOKEN-Z"),
	redeemCode: true
});

const code = (value) => ({ code: value, rewards: ["Fixture Reward x1"]});

const codeList = (lists) => ({
	genshin: [],
	starrail: [],
	zenless: [],
	honkai: [],
	tot: [],
	...lists
});

const ok = () => ({ statusCode: 200, body: { retcode: 0, message: "OK" } });
const retcode = (value, message = `fixture message for ${value}`) => ({ statusCode: 200, body: { retcode: value, message } });
// The body carries a marker, so a test can prove the response body is not logged.
const httpFailure = () => ({ statusCode: 503, body: { marker: "FIXTURE-RESPONSE-BODY" } });

// The fingerprint the patch stores, computed the same way, for tests that write
// state by hand as an older or damaged version would have left it.
const fingerprint = (account) => crypto.createHash("sha256")
	.update(String(HoyoLab.parseCookie(account.cookie, { whitelist: ["cookie_token_v2", "account_mid_v2", "account_id_v2", "cookie_token", "account_id"]})))
	.digest("hex")
	.slice(0, 16);

/**
 * One simulated deployment. The store outlives each run, and each run loads the
 * modules fresh, so every run is also a restart. That matches production, where
 * a cookie rotation means a Railway redeploy.
 */
const harness = ({ accounts, respond, seeded = { "starrail-code": ["OLDCODE0000"], "zenless-code": ["OLDCODE0000"]} }) => {
	const h = {
		accounts,
		respond,
		clock: Date.UTC(2026, 11, 25, 0, 0, 0),
		store: new Map(Object.entries(seeded).map(([k, v]) => [k, JSON.stringify(v)])),
		calls: [],
		logs: []
	};

	const record = level => (tag, message) => {
		h.logs.push(`${level} ${tag} ${typeof message === "string" ? message : JSON.stringify(message)}`);
	};

	h.install = () => {
		globalThis.app = {
			Cache: {
				get: async key => (h.store.has(key) ? JSON.parse(h.store.get(key)) : undefined),
				set: async ({ key, value }) => {
					h.store.set(key, JSON.stringify(value));
				}
			},
			HoyoLab: {
				getActiveAccounts: ({ whitelist } = {}) => h.accounts.filter(a => !whitelist || a.platform === whitelist),
				parseCookie: HoyoLab.parseCookie,
				get: () => null
			},
			Got: async (_name, options) => {
				const { cdkey, uid, game_biz: gameBiz } = options.searchParams;
				h.calls.push({ code: cdkey, uid, gameBiz, at: h.clock });
				return h.respond({ code: cdkey, uid, gameBiz, calls: h.calls });
			},
			Date: { now: () => h.clock },
			Logger: {
				info: record("info"),
				log: record("log"),
				warn: record("warn"),
				debug: record("debug"),
				error: record("error")
			},
			// The real class: its message appends args, which is what made the
			// response body leak into logs.
			Error: ProjectError
		};
	};

	h.run = async (codes, at) => {
		if (typeof at === "number") {
			h.clock = at;
		}

		const { checkAndRedeem } = h.load();
		const result = await checkAndRedeem(codes, { now: h.clock, requestIntervalMs: 0 });
		return result ?? { success: [], failed: [], manual: []};
	};

	// Loads the modules fresh without running them, for tests that need two
	// calls into one process.
	h.load = () => {
		delete require.cache[UTILS];
		for (const file of GAME_MODULES) {
			delete require.cache[file];
		}

		h.install();
		return require(UTILS);
	};

	h.state = account => JSON.parse(h.store.get(`starrail-code:${account.region}:${account.uid}`) ?? "null");
	h.setState = (account, value) => h.store.set(`starrail-code:${account.region}:${account.uid}`, JSON.stringify(value));

	h.seen = game => JSON.parse(h.store.get(`${game}-code`) ?? "[]");
	h.callsFor = value => h.calls.filter(c => c.code === value);

	return h;
};

const loadUtils = () => {
	delete require.cache[UTILS];
	return require(UTILS);
};

test.afterEach(() => {
	delete globalThis.app;
});

test("a code that fails for a temporary reason stays queued and is redeemed on a later run", async () => {
	// The August 2026 shape: the redemption credential is dead when the code
	// appears. Before this change the code was marked seen after the first run
	// whatever happened, so it was lost for good.
	let healthy = false;
	const h = harness({
		accounts: [starrailAccount("800000001")],
		respond: () => (healthy ? ok() : retcode(-1071, "Please log in to your account first."))
	});
	const codes = codeList({ starrail: [code("FIXTURECODE1")]});
	const t0 = h.clock;

	const first = await h.run(codes, t0);
	assert.strictEqual(h.callsFor("FIXTURECODE1").length, 1);
	assert.ok(!h.seen("starrail").includes("FIXTURECODE1"), "a failed code must not be marked seen");
	assert.strictEqual(first.failed.length, 1);
	assert.strictEqual(first.failed[0].retcode, -1071);
	assert.strictEqual(first.failed[0].willRetry, true);

	healthy = true;
	const second = await h.run(codes, t0 + 15 * MINUTE);
	assert.strictEqual(h.callsFor("FIXTURECODE1").length, 2, "the next 15-minute run retries it");
	assert.strictEqual(second.success.length, 1);
	assert.ok(h.seen("starrail").includes("FIXTURECODE1"), "a redeemed code leaves the queue");

	await h.run(codes, t0 + 30 * MINUTE);
	assert.strictEqual(h.callsFor("FIXTURECODE1").length, 2, "a redeemed code is never requested again");
});

test("a code that keeps failing backs off to six hours and is reported once, not every run", async () => {
	const h = harness({
		accounts: [starrailAccount("800000001")],
		respond: () => retcode(-1071, "Please log in to your account first.")
	});
	const codes = codeList({ starrail: [code("FIXTURECODE2")]});
	const t0 = h.clock;

	let receipts = 0;
	for (let t = 0; t < 24 * HOUR; t += 15 * MINUTE) {
		const result = await h.run(codes, t0 + t);
		receipts += result.failed.length;
	}

	const attemptMinutes = h.callsFor("FIXTURECODE2").map(c => (c.at - t0) / MINUTE);
	// 15, 30, 60, 120, 240 minutes, then the six-hour cap.
	assert.deepStrictEqual(attemptMinutes, [0, 15, 45, 105, 225, 465, 825, 1185]);
	assert.strictEqual(receipts, 1, "one Receipt for one distinct failure");

	const repeats = h.logs.filter(line => line.includes("FIXTURECODE2 still not redeemed (retcode -1071"));
	assert.strictEqual(repeats.length, attemptMinutes.length - 1, "every repeat still reaches the log with its retcode");
});

for (const [value, meaning] of [[-2001, "expired"], [-2003, "invalid"], [-2006, "usage limit reached"], [-2017, "already used"]]) {
	test(`retcode ${value} (${meaning}) ends the code after one attempt`, async () => {
		const h = harness({
			accounts: [starrailAccount("800000001")],
			respond: () => retcode(value)
		});
		const codes = codeList({ starrail: [code("FIXTURECODE3")]});
		const t0 = h.clock;

		const first = await h.run(codes, t0);
		assert.strictEqual(first.failed.length, 1);
		assert.ok(h.seen("starrail").includes("FIXTURECODE3"));

		await h.run(codes, t0 + 7 * HOUR);
		assert.strictEqual(h.callsFor("FIXTURECODE3").length, 1, "a final outcome is never retried");
		// Checked last: the unpatched fork already behaved this way, and lacks
		// only this field.
		assert.strictEqual(first.failed[0].willRetry, false);
	});
}

test("a rotated cookie is retried at once instead of waiting out the backoff", async () => {
	let token = "FIXTURE-REDEEM-TOKEN-A";
	const h = harness({
		accounts: [starrailAccount("800000001")],
		respond: () => (token === "FIXTURE-REDEEM-TOKEN-A" ? retcode(-1071) : ok())
	});
	const codes = codeList({ starrail: [code("FIXTURECODE4")]});
	const t0 = h.clock;

	await h.run(codes, t0);
	await h.run(codes, t0 + 15 * MINUTE);
	assert.strictEqual(h.callsFor("FIXTURECODE4").length, 2);

	// Twenty minutes in, the next attempt is not due until 45. Jane rotates the
	// cookie, which redeploys the container with the new value.
	token = "FIXTURE-REDEEM-TOKEN-A2";
	h.accounts = [starrailAccount("800000001", token)];
	const rotated = await h.run(codes, t0 + 20 * MINUTE);

	assert.strictEqual(h.callsFor("FIXTURECODE4").length, 3, "the new cookie is tried immediately");
	assert.strictEqual(rotated.success.length, 1);
	assert.ok(h.seen("starrail").includes("FIXTURECODE4"));
});

test("a failed HTTP request leaves that code pending and no longer stops the other games", async () => {
	const h = harness({
		accounts: [starrailAccount("800000001"), zenlessAccount("900000001")],
		respond: ({ gameBiz }) => (gameBiz === "hkrpg_global" ? httpFailure() : ok())
	});
	const codes = codeList({
		starrail: [code("FIXTURECODE5")],
		zenless: [code("FIXTURECODE6")]
	});

	const result = await h.run(codes);

	assert.strictEqual(h.callsFor("FIXTURECODE6").length, 1, "Zenless runs after Star Rail and must still be attempted");
	assert.strictEqual(result.success.length, 1);
	assert.strictEqual(result.failed.length, 1);
	assert.strictEqual(result.failed[0].retcode, null);
	assert.ok(!h.seen("starrail").includes("FIXTURECODE5"));
	assert.ok(h.seen("zenless").includes("FIXTURECODE6"));
	const line = h.logs.find(entry => entry.startsWith("error") && entry.includes("FIXTURECODE5"));
	assert.ok(line, "the failed request is logged at error level, as the escaped throw was");
	assert.match(line, /status 503/);
	assert.match(line, /will be retried/);
	assert.doesNotMatch(line, /FIXTURE-RESPONSE-BODY/, "the response body stays out of the log");
});

test("a request error whose message carries the URL does not put the URL or cdkey in the log", async () => {
	// A got ParseError's message ends with the request URL, cdkey included.
	const h = harness({
		accounts: [starrailAccount("800000001")],
		respond: () => {
			const e = new Error("Unexpected token < in JSON at position 0 in \"https://sg-hkrpg-api.hoyoverse.com/common/apicdkey/api/webExchangeCdkeyRisk?uid=800000001&cdkey=FIXTURECODE15\"");
			e.name = "ParseError";
			e.code = "ERR_BODY_PARSE_FAILURE";
			throw e;
		}
	});

	const result = await h.run(codeList({ starrail: [code("FIXTURECODE15")]}));

	assert.strictEqual(result.failed.length, 1);
	const line = h.logs.find(entry => entry.startsWith("error") && entry.includes("FIXTURECODE15"));
	assert.ok(line);
	assert.match(line, /ParseError, code ERR_BODY_PARSE_FAILURE/);
	assert.doesNotMatch(line, /cdkey=|https:\/\//);
});

test("a code stays queued until every account is done with it, and done accounts are not asked again", async () => {
	let bHealthy = false;
	const h = harness({
		accounts: [starrailAccount("800000001"), starrailAccount("800000002")],
		respond: ({ uid }) => (uid === "800000001" || bHealthy ? ok() : retcode(-1071))
	});
	const codes = codeList({ starrail: [code("FIXTURECODE7")]});
	const t0 = h.clock;

	await h.run(codes, t0);
	assert.ok(!h.seen("starrail").includes("FIXTURECODE7"));

	bHealthy = true;
	await h.run(codes, t0 + 15 * MINUTE);
	const byUid = h.callsFor("FIXTURECODE7").map(c => c.uid);
	assert.deepStrictEqual(byUid, ["800000001", "800000002", "800000002"]);
	assert.ok(h.seen("starrail").includes("FIXTURECODE7"));
});

test("the backoff holds across a restart, because state is kept in the cache, not in process memory", async () => {
	const h = harness({
		accounts: [starrailAccount("800000001")],
		respond: () => retcode(-1071)
	});
	const codes = codeList({ starrail: [code("FIXTURECODE8")]});
	const t0 = h.clock;

	await h.run(codes, t0);
	// Every h.run loads the modules fresh, so this is a new process reading the
	// same cache file. A restart is not a credential change, so nothing is due.
	await h.run(codes, t0 + 5 * MINUTE);
	assert.strictEqual(h.callsFor("FIXTURECODE8").length, 1);
});

test("kept: the very first run seeds the seen list without redeeming anything", async () => {
	const h = harness({
		accounts: [starrailAccount("800000001")],
		respond: () => ok(),
		seeded: {}
	});

	await h.run(codeList({ starrail: [code("FIXTURECODE9")]}));

	assert.strictEqual(h.calls.length, 0);
	assert.deepStrictEqual(h.seen("starrail"), ["FIXTURECODE9"]);
});

test("changed: with no eligible account the code stays queued, and is redeemed once an account can", async () => {
	// redeemCode turns false on its own when a rotated cookie lacks the
	// redemption fields. Before, codes listed meanwhile were marked seen and lost.
	const disabled = { ...starrailAccount("800000001"), redeemCode: false };
	const h = harness({ accounts: [disabled], respond: () => ok() });
	const codes = codeList({ starrail: [code("FIXTURECODE10")]});

	await h.run(codes);
	assert.strictEqual(h.calls.length, 0, "nothing is requested while no account can redeem");
	assert.ok(!h.seen("starrail").includes("FIXTURECODE10"));

	h.accounts = [starrailAccount("800000001")];
	const later = await h.run(codes, h.clock + 15 * MINUTE);
	assert.strictEqual(later.success.length, 1);
	assert.ok(h.seen("starrail").includes("FIXTURECODE10"));
});

test("no credential value reaches the cache or the logs", async () => {
	let token = "FIXTURE-REDEEM-TOKEN-A";
	const h = harness({
		accounts: [starrailAccount("800000001", token)],
		respond: () => retcode(-1071)
	});
	const codes = codeList({ starrail: [code("FIXTURECODE11")]});

	await h.run(codes, h.clock);
	token = "FIXTURE-REDEEM-TOKEN-A2";
	h.accounts = [starrailAccount("800000001", token)];
	await h.run(codes, h.clock + MINUTE);

	const everything = [...h.store.values(), ...h.logs].join("\n");
	assert.ok(!everything.includes("FIXTURE-REDEEM-TOKEN"), "only a fingerprint of the cookie may be stored");
	assert.ok(!everything.includes("fixture-ltoken"));
	const state = JSON.parse(h.store.get("starrail-code:prod_official_usa:800000001"));
	assert.match(state.pending.FIXTURECODE11.credential, /^[0-9a-f]{16}$/);
});

test("message wording: already-used reads as a refused code, and a pending code says it will be retried", () => {
	globalThis.app = { Error };
	const { buildMessage, classifyRedeemFailure } = loadUtils();
	const account = starrailAccount("800000001");

	assert.strictEqual(classifyRedeemFailure(-2017), "known-code");
	assert.strictEqual(classifyRedeemFailure(-2006), "known-code");
	assert.strictEqual(classifyRedeemFailure(-1071), "unexpected");

	const used = buildMessage("failed", { account, code: code("FIXTURECODE12"), retcode: -2017, reason: "Already used", willRetry: false }).telegram;
	assert.match(used, /Code Not Redeemed \(Already used\)/);
	assert.doesNotMatch(used, /retry/);

	const pending = buildMessage("failed", { account, code: code("FIXTURECODE12"), retcode: -1071, reason: "Please log in", willRetry: true }).telegram;
	assert.match(pending, /Unexpected Code Redemption Failure/);
	assert.match(pending, /will retry this code on its own/);

	const gaveUp = buildMessage("failed", { account, code: code("FIXTURECODE12"), retcode: -2011, reason: "Level too low", willRetry: false, gaveUp: true }).telegram;
	assert.match(gaveUp, /refused this code 12 times over about two days/);
	assert.match(gaveUp, /A new cookie will try it again/);
	assert.doesNotMatch(gaveUp, /will retry this code on its own/);
});

test("a retry is made up to five minutes early, so cron jitter and a slow code fetch do not skip a run", async () => {
	const h = harness({
		accounts: [starrailAccount("800000001")],
		respond: () => retcode(-1071)
	});
	const codes = codeList({ starrail: [code("FIXTURECODE16")]});
	const t0 = h.clock;

	await h.run(codes, t0);
	await h.run(codes, t0 + 9 * MINUTE);
	assert.strictEqual(h.callsFor("FIXTURECODE16").length, 1, "more than five minutes early is too early");
	await h.run(codes, t0 + 10 * MINUTE);
	assert.strictEqual(h.callsFor("FIXTURECODE16").length, 2);
});

test("a rotated cookie that fails the same way sends a fresh Receipt and restarts the backoff", async () => {
	const h = harness({
		accounts: [starrailAccount("800000001")],
		respond: () => retcode(-1071)
	});
	const codes = codeList({ starrail: [code("FIXTURECODE17")]});
	const t0 = h.clock;

	for (const minutes of [0, 15, 45, 105]) {
		await h.run(codes, t0 + minutes * MINUTE);
	}
	assert.strictEqual(h.state(h.accounts[0]).pending.FIXTURECODE17.attempts, 4);

	h.accounts = [starrailAccount("800000001", "FIXTURE-REDEEM-TOKEN-B")];
	const rotated = await h.run(codes, t0 + 110 * MINUTE);
	assert.strictEqual(rotated.failed.length, 1, "Jane learns the new cookie did not fix it");
	assert.strictEqual(h.state(h.accounts[0]).pending.FIXTURECODE17.attempts, 1);

	await h.run(codes, t0 + 125 * MINUTE);
	assert.strictEqual(h.callsFor("FIXTURECODE17").length, 6, "next try 15 minutes after the new cookie, not hours");
});

test("a cookie change outside the redemption fields does not bypass the backoff", async () => {
	const h = harness({
		accounts: [starrailAccount("800000001")],
		respond: () => retcode(-1071)
	});
	const codes = codeList({ starrail: [code("FIXTURECODE18")]});
	const t0 = h.clock;

	await h.run(codes, t0);
	h.accounts = [{ ...starrailAccount("800000001"), cookie: starrailAccount("800000001").cookie.replace("fixture-ltoken", "fixture-ltoken-rotated") }];
	await h.run(codes, t0 + 2 * MINUTE);

	assert.strictEqual(h.callsFor("FIXTURECODE18").length, 1, "only the fields redemption sends count as a new credential");
});

test("a final outcome after a temporary one is reported, never logged as a retry", async () => {
	// State left by an older version that treated -2006 as temporary: the same
	// retcode is now final. It must end the code with a Receipt.
	const account = starrailAccount("800000001");
	const h = harness({ accounts: [account], respond: () => retcode(-2006, "Fixture usage limit") });
	const t0 = h.clock;
	h.setState(account, {
		done: [],
		pending: { FIXTURECODE19: { retcode: -2006, attempts: 3, lastAttemptAt: t0 - 7 * HOUR, credential: fingerprint(account) } }
	});

	const result = await h.run(codeList({ starrail: [code("FIXTURECODE19")]}), t0);

	assert.strictEqual(result.failed.length, 1);
	assert.strictEqual(result.failed[0].willRetry, false);
	assert.ok(h.seen("starrail").includes("FIXTURECODE19"));
	assert.ok(!h.logs.some(line => line.includes("FIXTURECODE19 still not redeemed")));
});

for (const [label, entry] of [
	["string timestamp and count", { retcode: -1071, attempts: "2", lastAttemptAt: "1766620800000" }],
	["non-numeric count", { retcode: -1071, attempts: "x", lastAttemptAt: 0 }],
	["timestamp in the future", { retcode: -1071, attempts: 1, lastAttemptAt: 8.64e15 }],
	["string refusal count", { retcode: -1071, attempts: 1, lastAttemptAt: 0, refusals: "3" }],
	["gaveUp that is not true or false", { retcode: -1071, attempts: 12, lastAttemptAt: 0, refusals: 12, gaveUp: "yes" }]
]) {
	test(`damaged state (${label}) means one attempt now, never a code stuck forever`, async () => {
		const account = starrailAccount("800000001");
		const h = harness({ accounts: [account], respond: () => retcode(-1071) });
		h.setState(account, { done: [], pending: { FIXTURECODE20: { ...entry, credential: fingerprint(account) } } });

		await h.run(codeList({ starrail: [code("FIXTURECODE20")]}));

		assert.strictEqual(h.callsFor("FIXTURECODE20").length, 1);
		const stored = h.state(account).pending.FIXTURECODE20;
		assert.strictEqual(stored.attempts, 1);
		assert.strictEqual(stored.lastAttemptAt, h.clock);
	});
}

test("state keeps only codes that are still listed", async () => {
	const account = starrailAccount("800000001");
	const h = harness({ accounts: [account], respond: () => retcode(-1071) });
	const t0 = h.clock;

	await h.run(codeList({ starrail: [code("FIXTURECODE21"), code("FIXTURECODE22")]}), t0);
	assert.deepStrictEqual(Object.keys(h.state(account).pending).sort(), ["FIXTURECODE21", "FIXTURECODE22"]);

	await h.run(codeList({ starrail: [code("FIXTURECODE22")]}), t0 + 15 * MINUTE);
	assert.deepStrictEqual(Object.keys(h.state(account).pending), ["FIXTURECODE22"]);
});

test("a run that dies part-way keeps what it already did", async () => {
	const h = harness({ accounts: [starrailAccount("800000001")], respond: () => ok() });
	const codes = codeList({ starrail: [code("FIXTURECODE23"), code("FIXTURECODE24")]});
	const t0 = h.clock;

	// The cache write after the second request fails, as a full disk would.
	const { checkAndRedeem } = h.load();
	const set = globalThis.app.Cache.set;
	let writes = 0;
	globalThis.app.Cache.set = async (entry) => {
		if (entry.key.includes(":") && ++writes === 2) {
			throw new Error("fixture: disk full");
		}
		return set(entry);
	};
	await assert.rejects(checkAndRedeem(codes, { now: t0, requestIntervalMs: 0 }));

	await h.run(codes, t0 + 15 * MINUTE);
	assert.strictEqual(h.callsFor("FIXTURECODE23").length, 1, "the redeemed code was saved before the crash and is not asked again");
	assert.strictEqual(h.callsFor("FIXTURECODE24").length, 2);
});

test("a run that starts while the last one is still going is skipped", async () => {
	let release;
	const gate = new Promise(resolve => {
		release = resolve;
	});
	const h = harness({
		accounts: [starrailAccount("800000001")],
		respond: async () => {
			await gate;
			return ok();
		}
	});
	const codes = codeList({ starrail: [code("FIXTURECODE25")]});

	const { checkAndRedeem } = h.load();
	const first = checkAndRedeem(codes, { now: h.clock, requestIntervalMs: 0 });
	await new Promise(resolve => setImmediate(resolve));
	// Raced against a timer, so a missing guard fails here instead of hanging.
	const second = await Promise.race([
		checkAndRedeem(codes, { now: h.clock, requestIntervalMs: 0 }),
		new Promise(resolve => setTimeout(() => resolve("still running"), 100))
	]);
	release();
	await first;

	assert.strictEqual(second, undefined, "the second run returns at once");
	assert.ok(h.logs.some(line => line.includes("previous redemption run is still going")));
	assert.strictEqual(h.callsFor("FIXTURECODE25").length, 1, "the code was requested once, not twice");

	await checkAndRedeem(codeList({ starrail: [code("FIXTURECODE26")]}), { now: h.clock, requestIntervalMs: 0 });
	assert.strictEqual(h.callsFor("FIXTURECODE26").length, 1, "the guard is released afterwards, even though the next run is new");
});

/**
 * What would show the choice is wrong. These do not prove the choice right.
 * They pin the two bets the retry rule makes, so the cost of each bet is a
 * number, and they show the exact log lines production would print if a bet
 * were losing.
 */

test("wrong-choice evidence: a retcode treated as temporary that is really final costs 12 requests over about two days, then one warning that names it", async () => {
	// -2011 ("level too low" in upstream's tests) is not in the final set, so it
	// is retried. If it is really final, this is the whole cost, per code and
	// account and cookie: 8 requests on day one, 4 on day two, then nothing.
	const h = harness({
		accounts: [starrailAccount("800000001")],
		respond: () => retcode(-2011, "Fixture level too low")
	});
	const codes = codeList({ starrail: [code("FIXTURECODE13")]});
	const t0 = h.clock;

	let receipts = 0;
	for (let t = 0; t < 96 * HOUR; t += 15 * MINUTE) {
		receipts += (await h.run(codes, t0 + t)).failed.length;
	}

	const day = n => h.callsFor("FIXTURECODE13").filter(c => c.at >= t0 + n * 24 * HOUR && c.at < t0 + (n + 1) * 24 * HOUR).length;
	assert.deepStrictEqual([day(0), day(1), day(2), day(3)], [8, 4, 0, 0]);
	assert.strictEqual(receipts, 2, "one when it first fails, one when the bot gives up");

	// The trail to look for in Railway logs. Several attempts with one
	// unchanging retcode, on a cookie the Kuma probe calls healthy, means that
	// retcode belongs in FINAL_REDEMPTION_RETCODES. The give-up warning says so.
	const trail = h.logs.filter(line => /FIXTURECODE13 still not redeemed \(retcode -2011, attempt \d+\)/.test(line));
	assert.strictEqual(trail.length, 10);
	const warnings = h.logs.filter(line => line.startsWith("warn ") && line.includes("FIXTURECODE13 given up after 12 refusals"));
	assert.strictEqual(warnings.length, 1);
	assert.match(warnings[0], /last retcode -2011/);
	assert.strictEqual(h.state(h.accounts[0]).pending.FIXTURECODE13.gaveUp, true);
	assert.ok(!h.seen("starrail").includes("FIXTURECODE13"), "kept out of the seen list, so a new cookie can still try it");
});

test("the refusal limit: a given-up code is tried again at once with a new cookie, and the count starts over", async () => {
	const h = harness({
		accounts: [starrailAccount("800000001")],
		respond: ({ calls }) => (calls.length <= 13 ? retcode(-2011, "Fixture level too low") : ok())
	});
	const codes = codeList({ starrail: [code("FIXTURECODE21")]});
	const t0 = h.clock;

	for (let t = 0; t < 72 * HOUR; t += 15 * MINUTE) {
		await h.run(codes, t0 + t);
	}
	assert.strictEqual(h.callsFor("FIXTURECODE21").length, 12);

	h.accounts = [starrailAccount("800000001", "FIXTURE-REDEEM-TOKEN-B")];
	const rotated = await h.run(codes, t0 + 72 * HOUR);
	assert.strictEqual(h.callsFor("FIXTURECODE21").length, 13, "tried at once with the new cookie");
	assert.strictEqual(rotated.failed.length, 1, "a fresh Receipt for the new cookie");
	const stored = h.state(h.accounts[0]).pending.FIXTURECODE21;
	assert.deepStrictEqual([stored.attempts, stored.refusals, stored.gaveUp], [1, 1, undefined]);

	const redeemed = await h.run(codes, t0 + 72 * HOUR + 15 * MINUTE);
	assert.strictEqual(redeemed.success.length, 1);
	assert.ok(h.seen("starrail").includes("FIXTURECODE21"));
});

test("the refusal limit: failed requests never count, so a code survives an outage of any length", async () => {
	// Four days of failed requests, then two refusals, then success. Under a
	// limit that counted attempts, the code would have been dropped on day two,
	// which is the August loss again.
	const outageEnds = Date.UTC(2026, 11, 29);
	let answered = 0;
	const h = harness({
		accounts: [starrailAccount("800000001")],
		respond: () => {
			if (h.clock < outageEnds) {
				return httpFailure();
			}
			answered += 1;
			return answered <= 2 ? retcode(-2011) : ok();
		}
	});
	const codes = codeList({ starrail: [code("FIXTURECODE22")]});
	const t0 = h.clock;

	let redeemed = 0;
	for (let t = 0; t < 5 * 24 * HOUR; t += 15 * MINUTE) {
		redeemed += (await h.run(codes, t0 + t)).success.length;
	}

	const outageCalls = h.calls.filter(c => c.at < outageEnds).length;
	assert.ok(outageCalls > 12, `retried through the outage (${outageCalls} attempts)`);
	assert.strictEqual(redeemed, 1, "redeemed once the endpoint answered yes");
	assert.ok(!h.logs.some(line => line.includes("given up")));
});

test("the refusal limit: cooldown answers (-2016) do not count", async () => {
	const h = harness({
		accounts: [starrailAccount("800000001")],
		respond: () => retcode(-2016, "Fixture cooldown")
	});
	const codes = codeList({ starrail: [code("FIXTURECODE23")]});
	const t0 = h.clock;

	for (let t = 0; t < 4 * 24 * HOUR; t += 15 * MINUTE) {
		await h.run(codes, t0 + t);
	}

	const stored = h.state(h.accounts[0]).pending.FIXTURECODE23;
	assert.ok(stored.attempts > 12, `still being retried after ${stored.attempts} attempts`);
	assert.strictEqual(stored.refusals, 0);
	assert.strictEqual(stored.gaveUp, undefined);
});

test("the refusal limit: a pending entry written before it existed carries on, counting from zero", async () => {
	// The shape sha-a868007 writes in production: no refusals, no gaveUp.
	const account = starrailAccount("800000001");
	const h = harness({ accounts: [account], respond: () => retcode(-2011) });
	const t0 = h.clock;
	h.setState(account, {
		done: [],
		pending: { FIXTURECODE24: { retcode: -2011, attempts: 20, lastAttemptAt: t0 - 7 * HOUR, credential: fingerprint(account) } }
	});

	const result = await h.run(codeList({ starrail: [code("FIXTURECODE24")]}), t0);

	assert.strictEqual(h.callsFor("FIXTURECODE24").length, 1);
	assert.strictEqual(result.failed.length, 0, "a repeat of the stored retcode, so logged, not a Receipt");
	const stored = h.state(account).pending.FIXTURECODE24;
	assert.deepStrictEqual([stored.attempts, stored.refusals], [21, 1]);
});

test("wrong-choice evidence: a retcode treated as final that was really temporary loses the code, as before", async () => {
	// -2006 is final on upstream's reading ("usage limit reached"). If it really
	// meant a temporary per-account cap, the code is dropped exactly as every
	// failed code was dropped before this change. The sign would be Jane
	// redeeming such a code by hand afterwards and it working.
	let calls = 0;
	const h = harness({
		accounts: [starrailAccount("800000001")],
		respond: () => (++calls === 1 ? retcode(-2006, "Fixture usage limit") : ok())
	});
	const codes = codeList({ starrail: [code("FIXTURECODE14")]});
	const t0 = h.clock;

	const first = await h.run(codes, t0);
	await h.run(codes, t0 + 15 * MINUTE);
	await h.run(codes, t0 + 7 * HOUR);

	assert.strictEqual(h.callsFor("FIXTURECODE14").length, 1, "never retried, even though the endpoint would now accept it");
	assert.match(buildFailedText(first), /Code Not Redeemed \(Fixture usage limit\)/);
});

const buildFailedText = (result) => {
	const { buildMessage } = require(UTILS);
	return buildMessage("failed", result.failed[0]).telegram;
};
