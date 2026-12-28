const crypto = require("node:crypto");
const { setTimeout } = require("node:timers/promises");
const { redactUrl } = require("../../object/redact.js");

/**
 * Retcodes after which a code can never redeem for this account, so the code is
 * done and is never tried again. Every other outcome, including an unknown
 * retcode or a failed HTTP request, leaves the code pending for a later run.
 *
 * One owner for that decision: the retry rule and the message wording both read
 * this set, so they cannot drift apart. The meanings come from upstream
 * (641b7a3, 88e731e) and have not been observed against this deployment yet:
 * -2001 expired, -2003 invalid, -2006 usage limit reached, -2017 already used.
 *
 * The bet is asymmetric on purpose. Retrying a code that was really final costs
 * a few requests a day until the code source stops listing it. Dropping a code
 * that only failed for a moment loses the reward for good, which is what
 * happened to every code that failed during the August 2026 outage.
 */
const FINAL_REDEMPTION_RETCODES = new Set([-2001, -2003, -2006, -2017]);

// A pending code waits before its next attempt: 15 minutes, doubling, capped at
// six hours. The grace absorbs cron jitter and a slow code fetch, so a 15-minute
// schedule really does retry on the next run instead of the one after.
const RETRY_BASE_MS = 15 * 60 * 1000;
const RETRY_CAP_MS = 6 * 60 * 60 * 1000;
const RETRY_GRACE_MS = 5 * 60 * 1000;
const REQUEST_INTERVAL_MS = 6000;

// HoYoverse refusing a code this many times with one cookie ends the retries for
// that cookie: about 44 hours with the backoff above, then one Receipt and one
// warning that names the retcode. Without a limit, a retcode that is really
// final but missing from the set above was retried four times a day for as long
// as the code source listed the code. Only answers count. A failed request has
// no retcode and does not count, so an outage of any length still keeps the
// code, which is what the retry exists for. A new cookie starts again.
const MAX_REFUSALS = 12;

// Answers that mean "not now" rather than "no", so they do not count as a
// refusal. The meaning is the fork's own (hoyolab-modules/error-messages.js).
const COOLDOWN_RETCODES = new Set([-2016]);

const REDEMPTION_COOKIE_KEYS = ["cookie_token_v2", "account_mid_v2", "account_id_v2", "cookie_token", "account_id"];

const retryDelay = (attempts) => Math.min(RETRY_BASE_MS * (2 ** Math.max(0, attempts - 1)), RETRY_CAP_MS);

const GAME_CONFIG = [
	{
		key: "genshin",
		modulePath: "./genshin",
		cacheKey: "genshin-code",
		accountFilter: "genshin",
		platform: "genshin",
		redeemable: true,
		redemptionLink: "https://genshin.hoyoverse.com/en/gift"
	},
	{
		key: "starrail",
		modulePath: "./starrail",
		cacheKey: "starrail-code",
		accountFilter: "starrail",
		platform: "starrail",
		redeemable: true,
		redemptionLink: "https://hsr.hoyoverse.com/gift"
	},
	{
		key: "zenless",
		modulePath: "./zenless",
		cacheKey: "zenless-code",
		accountFilter: "nap",
		platform: "nap",
		redeemable: true,
		redemptionLink: "https://zenless.hoyoverse.com/redemption"
	},
	{
		key: "honkai",
		modulePath: "./honkai",
		cacheKey: "honkai-code",
		accountFilter: "honkai",
		platform: "honkai",
		redeemable: false,
		manualReason: "Redeem this code via the in-game exchange center."
	},
	{
		key: "tot",
		modulePath: "./tot",
		cacheKey: "tot-code",
		accountFilter: "tot",
		platform: "tot",
		redeemable: false,
		manualReason: "Redeem this code from the in-game Exchange menu."
	}
];

const REDEMPTION_LINKS = GAME_CONFIG.reduce((acc, game) => {
	if (game.redemptionLink) {
		acc[game.platform] = game.redemptionLink;
	}
	return acc;
}, {});

const DEFAULT_MANUAL_REASON = "Redeem this code from within the game client.";

const toUpperCase = (value) => String(value).toUpperCase();
const formatCodeValue = (code) => String(code?.code ?? "").toUpperCase();

const getCachedCodes = async (cacheKey) => {
	const cachedCodes = await app.Cache.get(cacheKey);
	return Array.isArray(cachedCodes) ? cachedCodes.map(toUpperCase) : [];
};

const appendCodesToCache = async (game, codes) => {
	if (!Array.isArray(codes) || codes.length === 0) {
		return;
	}

	const existingCodes = await getCachedCodes(game.cacheKey);
	const codeSet = new Set(existingCodes);

	let hasUpdates = false;
	for (const code of codes) {
		const normalized = formatCodeValue(code);
		if (!normalized) {
			continue;
		}

		if (codeSet.has(normalized)) {
			continue;
		}

		codeSet.add(normalized);
		hasUpdates = true;
	}

	if (!hasUpdates) {
		return;
	}

	await app.Cache.set({
		key: game.cacheKey,
		value: Array.from(codeSet)
	});
};

const fetchCodes = async () => {
	const settled = await Promise.allSettled(
		GAME_CONFIG.map(async (game) => {
			const module = require(game.modulePath);
			return await module.fetchData();
		})
	);

	return settled.reduce((acc, result, index) => {
		const game = GAME_CONFIG[index];

		if (result.status === "fulfilled" && Array.isArray(result.value)) {
			acc[game.key] = result.value;
		}
		else {
			// A dead code source is indistinguishable from a quiet day: both yield
			// an empty list and redemption simply never runs. That is the same
			// shape as the twelve-day outage, where nothing exercised the
			// credential so nothing could report. Degrading to [] is still the
			// right behaviour, since one broken source must not stop the others,
			// but it must not be silent.
			const reason = (result.status === "rejected")
				? `threw (${result.reason?.message ?? String(result.reason)})`
				: "reported a fetch failure, see the debug line above for the HTTP detail";

			app.Logger.warn("CodeRedeem", `Code source for ${game.key} failed (${reason}), so nothing will be redeemed for it this run`);
			acc[game.key] = [];
		}

		return acc;
	}, {});
};

/**
 * Per-account redemption state, kept in the volume-backed cache so it survives
 * the restarts that a cookie rotation causes.
 *
 *   done:    codes that will never need another attempt for this account
 *   pending: CODE -> { retcode, attempts, lastAttemptAt, credential }
 *
 * credential is a 16-hex-character fingerprint of the redemption cookie fields,
 * never the value. It only answers "has the cookie changed since the last
 * attempt", because a rotated cookie should be tried at once, not after the
 * backoff. Malformed state reads as empty, which errs towards one extra attempt.
 *
 * Only codes the source still lists are kept, so the state cannot grow without
 * bound: a code that stops being listed can no longer be redeemed anyway.
 */
const accountStateKey = (game, account) => `${game.cacheKey}:${account.region}:${account.uid}`;

const loadAccountState = async (key) => {
	const stored = await app.Cache.get(key);
	const done = Array.isArray(stored?.done) ? stored.done.map(toUpperCase) : [];
	const pending = (stored?.pending && typeof stored.pending === "object" && !Array.isArray(stored.pending))
		? { ...stored.pending }
		: {};

	return { done: new Set(done), pending };
};

// A pending entry is trusted only if every field has the type the retry rule
// does arithmetic on. Anything else, including a timestamp in the future, reads
// as "no previous attempt", so the code is tried now rather than never.
const readPendingEntry = (entry, now) => {
	if (!entry || typeof entry !== "object") {
		return null;
	}

	// Entries written before the refusal limit have no refusals or gaveUp, and
	// count as no refusals yet.
	const { attempts, lastAttemptAt, credential, retcode, refusals = 0, gaveUp = false } = entry;
	const valid = Number.isInteger(attempts) && attempts > 0
		&& Number.isFinite(lastAttemptAt) && lastAttemptAt <= now + RETRY_GRACE_MS
		&& typeof credential === "string"
		&& (retcode === null || Number.isInteger(retcode))
		&& Number.isInteger(refusals) && refusals >= 0
		&& typeof gaveUp === "boolean";

	return valid ? { attempts, lastAttemptAt, credential, retcode, refusals, gaveUp } : null;
};

const saveAccountState = async (key, state) => {
	await app.Cache.set({
		key,
		value: {
			done: [...state.done],
			pending: state.pending
		}
	});
};

const credentialFingerprint = (account) => {
	const fields = app.HoyoLab.parseCookie(String(account.cookie ?? ""), {
		whitelist: REDEMPTION_COOKIE_KEYS
	});

	return crypto.createHash("sha256").update(String(fields)).digest("hex")
		.slice(0, 16);
};

const isFinalOutcome = (result) => result.success === true || FINAL_REDEMPTION_RETCODES.has(result.retcode);

// Named fields only. A request error's message can carry the request URL, and
// the project's Error appends its args, which here hold the response body.
const describeRequestError = (e) => {
	const parts = [e?.name ?? "Error"];
	const statusCode = e?.args?.statusCode ?? e?.response?.statusCode;
	if (Number.isInteger(statusCode)) {
		parts.push(`status ${statusCode}`);
	}
	if (typeof e?.code === "string") {
		parts.push(`code ${e.code}`);
	}

	return redactUrl(parts.join(", "));
};

/**
 * A failed HTTP request makes the per-game redeemCodes throw. Before, that throw
 * escaped the whole run, so codes for every later game were skipped too. Now it
 * becomes an ordinary non-final outcome with no retcode, and the code is retried.
 * Logged at error level, as the escaped throw was.
 */
const attemptRedemption = async (redeemCodes, account, code) => {
	try {
		return await redeemCodes(account, code);
	}
	catch (e) {
		app.Logger.error("CodeRedeem", `Redemption request for ${formatCodeValue(code)} failed (${describeRequestError(e)}), so it stays pending and will be retried`);
		return {
			success: false,
			retcode: null,
			reason: "Redemption request failed"
		};
	}
};

// The cron library does not wait for a run to finish before starting the next.
// Two overlapping runs would read the same state, both redeem, and the later
// save would overwrite the earlier one.
let redemptionRunning = false;

const checkAndRedeem = async (codes, options = {}) => {
	if (redemptionRunning) {
		app.Logger.info("CodeRedeem", "The previous redemption run is still going, so this run is skipped");
		return;
	}

	redemptionRunning = true;
	try {
		return await redeemListedCodes(codes, options);
	}
	finally {
		redemptionRunning = false;
	}
};

const redeemListedCodes = async (codes, options) => {
	const now = options.now ?? Date.now();
	const requestIntervalMs = options.requestIntervalMs ?? REQUEST_INTERVAL_MS;
	const newCodes = await checkCachedCodes(codes);

	if (Object.values(newCodes).every((i) => i.length === 0)) {
		return;
	}

	const success = [];
	const failed = [];
	const manual = [];

	for (const game of GAME_CONFIG) {
		const pendingCodes = newCodes[game.key] ?? [];
		if (pendingCodes.length === 0) {
			continue;
		}

		const accounts = app.HoyoLab.getActiveAccounts({
			whitelist: game.accountFilter
		});

		if (game.redeemable === false) {
			const manualEligibleAccounts = accounts.filter(acc => acc.redeemCode !== false);
			if (manualEligibleAccounts.length > 0) {
				const sampleAccount = manualEligibleAccounts[0];
				const platform = app.HoyoLab.get(sampleAccount.platform ?? game.accountFilter);
				const platformAssets = platform?.config?.assets ?? {};
				const accountAssets = sampleAccount.assets ?? {};

				for (const code of pendingCodes) {
					manual.push({
						gameKey: game.key,
						gameName: sampleAccount.game?.name ?? platformAssets.game ?? game.key.toUpperCase(),
						platform: game.platform,
						assets: {
							color: accountAssets.color ?? platform?.color ?? platformAssets.color ?? 0x5865F2,
							author: accountAssets.author ?? platformAssets.author ?? "HoyoLab Auto",
							logo: accountAssets.logo ?? platform?.logo ?? platformAssets.logo ?? null
						},
						reason: game.manualReason ?? DEFAULT_MANUAL_REASON,
						code
					});
				}
			}

			await appendCodesToCache(game, pendingCodes);
			continue;
		}

		const { redeemCodes } = require(game.modulePath);
		const listed = new Set(pendingCodes.map(formatCodeValue).filter(Boolean));
		const doneByAccount = [];

		for (const account of accounts) {
			if (account.redeemCode === false) {
				continue;
			}

			const stateKey = accountStateKey(game, account);
			const state = await loadAccountState(stateKey);
			const credential = credentialFingerprint(account);
			state.done = new Set([...state.done].filter(c => listed.has(c)));
			for (const stored of Object.keys(state.pending)) {
				if (!listed.has(stored)) {
					delete state.pending[stored];
				}
			}
			doneByAccount.push(state.done);

			for (const code of pendingCodes) {
				const normalized = formatCodeValue(code);
				if (!normalized || state.done.has(normalized)) {
					continue;
				}

				const previous = readPendingEntry(state.pending[normalized], now);
				const sameCredential = previous !== null && previous.credential === credential;
				if (sameCredential && previous.gaveUp) {
					continue;
				}

				const waiting = sameCredential
					&& now < previous.lastAttemptAt + retryDelay(previous.attempts) - RETRY_GRACE_MS;
				if (waiting) {
					continue;
				}

				const result = await attemptRedemption(redeemCodes, account, code);
				const retcode = result.retcode ?? null;
				const final = isFinalOutcome(result);
				let gaveUp = false;

				if (final) {
					state.done.add(normalized);
					delete state.pending[normalized];
				}
				else {
					// A new cookie starts the backoff and the refusal count again.
					const refused = retcode !== null && !COOLDOWN_RETCODES.has(retcode);
					const refusals = (sameCredential ? previous.refusals : 0) + (refused ? 1 : 0);
					gaveUp = refusals >= MAX_REFUSALS;

					// A code given up on stays here, not in done, so a new cookie can
					// try it again. It is pruned like any other once it is delisted.
					state.pending[normalized] = {
						retcode,
						attempts: (sameCredential ? previous.attempts : 0) + 1,
						refusals,
						...(gaveUp ? { gaveUp: true } : {}),
						lastAttemptAt: now,
						credential
					};
				}

				await saveAccountState(stateKey, state);

				if (result.success) {
					success.push({ account, code });
				}
				else {
					// A Receipt when a code fails in a new way: first failure, a
					// different retcode from the last attempt, a new cookie, or a final
					// outcome. A repeat of the last failure is logged with its retcode
					// and nothing more, so a retry loop cannot flood the Telegram log
					// the way routine messages buried the August failures.
					const repeat = !final
						&& !gaveUp
						&& sameCredential
						&& previous.retcode === retcode;

					if (gaveUp) {
						app.Logger.warn(`CodeRedeem:${game.key}:${account.uid}`, `${normalized} given up after ${MAX_REFUSALS} refusals with this cookie (last retcode ${retcode}). If retcode ${retcode} always means the code cannot work, add it to FINAL_REDEMPTION_RETCODES`);
					}

					if (repeat) {
						app.Logger.info(`CodeRedeem:${game.key}:${account.uid}`, `${normalized} still not redeemed (retcode ${retcode}, attempt ${state.pending[normalized].attempts}), will retry`);
					}
					else {
						failed.push({
							account,
							code,
							// Carried so a caller can classify a failure without another
							// deploy. reason is a localised vendor string, for humans only.
							retcode: result.retcode,
							reason: result.reason,
							willRetry: !final && !gaveUp,
							gaveUp
						});
					}
				}

				await setTimeout(requestIntervalMs);
			}
		}

		// A code leaves the queue only once every eligible account is done with it.
		// With no eligible account the code stays queued, as upstream does, so a
		// cookie that lost its redemption fields does not lose the codes listed
		// meanwhile. Nothing is requested for it until an account can redeem.
		if (doneByAccount.length > 0) {
			const completed = pendingCodes.filter(code => doneByAccount.every(done => done.has(formatCodeValue(code))));
			await appendCodesToCache(game, completed);
		}
	}

	return {
		success,
		failed,
		manual
	};
};

const buildMessage = (status, data) => {
	const isManual = status === "manual";
	const account = data.account ?? {};
	const assets = account.assets ?? data.assets ?? {};

	const gameName = account.game?.name
		?? data.gameName
		?? (data.gameKey ? data.gameKey.toUpperCase() : (account.platform ? account.platform.toUpperCase() : "Unknown Game"));

	const redeemLinkBase = REDEMPTION_LINKS[data.gameKey ?? data.platform ?? account.platform];
	const redeemLink = redeemLinkBase ? `${redeemLinkBase}?code=${data.code.code}` : null;

	let messageTitle;
	const detailLines = [];
	let includeRewards = false;
	let includeManualLink = false;
	let manualLinkLabel = "Manually Redeem Here";

	switch (status) {
		case "success":
			messageTitle = "Code Successfully Redeemed!";
			includeRewards = true;
			break;
		case "failed":
			messageTitle = classifyRedeemFailure(data.retcode) === "known-code"
				? `Code Not Redeemed (${data.reason})`
				: `Unexpected Code Redemption Failure (${data.reason})`;
			if (data.willRetry) {
				detailLines.push("The bot will retry this code on its own while the code is still listed.");
			}
			if (data.gaveUp) {
				detailLines.push(`HoYoverse refused this code ${MAX_REFUSALS} times over about two days, so the bot has stopped trying it. A new cookie will try it again.`);
			}
			includeManualLink = Boolean(redeemLink);
			break;
		case "manual":
			messageTitle = "Code Found - Manual Redemption Required";
			detailLines.push(data.reason ?? DEFAULT_MANUAL_REASON);
			includeRewards = true;
			includeManualLink = Boolean(redeemLink);
			manualLinkLabel = "Redeem Online";
			break;
		default:
			throw new app.Error({
				message: "Unknown code redeem status received.",
				args: { status }
			});
	}

	const headerLine = isManual
		? `[${gameName}]`
		: `[${gameName}] (${account.uid ?? "Unknown UID"}) ${account.nickname ?? "Unknown"}`;

	const messageParts = [
		headerLine,
		`\n${messageTitle}`
	];

	for (const line of detailLines) {
		messageParts.push(`\n${line}`);
	}

	messageParts.push(`\nCode: ${data.code.code}`);

	if (includeManualLink && redeemLink) {
		messageParts.push(`\n${manualLinkLabel}: ${redeemLink}`);
	}

	if (includeRewards && Array.isArray(data.code.rewards) && data.code.rewards.length > 0) {
		messageParts.push(`\nRewards: ${data.code.rewards.join(", ")}`);
	}

	const embedDescriptionParts = [
		isManual ? null : `(${account.uid ?? "Unknown UID"}) ${account.nickname ?? "Unknown"}`,
		`\n${messageTitle}`,
		...detailLines.map(line => `\n${line}`),
		`\nCode: ${data.code.code}`
	].filter(Boolean);

	if (includeManualLink && redeemLink) {
		embedDescriptionParts.push(`\n${manualLinkLabel}: ${redeemLink}`);
	}

	if (includeRewards && Array.isArray(data.code.rewards) && data.code.rewards.length > 0) {
		embedDescriptionParts.push(`\nRewards: ${data.code.rewards.join(", ")}`);
	}

	const embed = {
		color: assets.color ?? 0x5865F2,
		title: `${gameName} Code Redeem`,
		author: {
			name: assets.author ?? "HoyoLab Auto",
			icon_url: assets.logo ?? null
		},
		description: embedDescriptionParts.join(""),
		timestamp: new Date(),
		footer: {
			text: `${data.code.code}`,
			icon_url: assets.logo ?? null
		}
	};

	return {
		telegram: messageParts.join(""),
		embed
	};
};

// "known-code" means the request reached the code check and the code itself was
// refused, so authentication worked. Same set as the retry rule, by design.
const classifyRedeemFailure = retcode => FINAL_REDEMPTION_RETCODES.has(retcode)
	? "known-code"
	: "unexpected";

const checkCachedCodes = async (codes) => {
	const newCodes = {};

	for (const game of GAME_CONFIG) {
		const incomingCodes = Array.isArray(codes[game.key]) ? codes[game.key] : [];

		if (incomingCodes.length === 0) {
			newCodes[game.key] = [];
			continue;
		}

		const cachedCodes = await getCachedCodes(game.cacheKey);
		if (cachedCodes.length === 0) {
			const cachedValues = incomingCodes
				.map(formatCodeValue)
				.filter(Boolean);

			await app.Cache.set({
				key: game.cacheKey,
				value: cachedValues
			});
			newCodes[game.key] = [];
			continue;
		}

		newCodes[game.key] = incomingCodes.filter((code) => {
			const normalized = formatCodeValue(code);
			return normalized && !cachedCodes.includes(normalized);
		});
	}

	return newCodes;
};

module.exports = {
	fetchCodes,
	checkAndRedeem,
	buildMessage,
	classifyRedeemFailure,
	FINAL_REDEMPTION_RETCODES,
	COOLDOWN_RETCODES,
	MAX_REFUSALS,
	retryDelay
};
