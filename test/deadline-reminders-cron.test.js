const assert = require("node:assert/strict");
const test = require("node:test");

const { COMPLETION } = require("../object/deadline-reminder.js");
const ReminderState = require("../object/reminder-state.js");
const HoyoDate = require("../object/date.js");
const {
	actionMessage,
	actionPayload,
	reminderDelivery,
	reminderTitle,
	runAccount,
	weeklyCompletion,
	weeklyDetails
} = require("../crons/deadline-reminders/index.js");
const { sendPayload } = require("../singleton/notification-dispatch.js");
const Telegram = require("../platforms/telegram.js");
const Utils = require("../singleton/utils.js");

test("weekly completion only resolves supported valid counters", () => {
	assert.equal(weeklyCompletion("starrail", {
		weeklyBoss: 0,
		weeklyBossLimit: 3,
		rogueScore: 14_000,
		maxScore: 14_000
	}), COMPLETION.UNKNOWN);
	assert.equal(weeklyCompletion("starrail", {
		weeklyBoss: 0,
		weeklyBossLimit: 3,
		rogueScore: 18_000,
		maxScore: 18_000,
		tournUnlocked: true,
		tournScore: 18_000,
		tournMaxScore: 1000,
		gridFightScore: 18_000,
		gridFightTarget: 18_000,
		periodScore: 18_000,
		periodScoreTarget: 18_000
	}), COMPLETION.RESOLVED);
	assert.deepEqual(weeklyDetails("starrail", {
		weeklyBoss: 0,
		weeklyBossLimit: 3,
		rogueScore: 0,
		maxScore: 18_000,
		tournUnlocked: true,
		tournScore: 0,
		tournMaxScore: 1000,
		gridFightScore: 0,
		gridFightTarget: 18_000,
		periodScore: 18_000,
		periodScoreTarget: 18_000
	}), {
		status: COMPLETION.RESOLVED,
		components: [
			{ label: "Echo of War", current: 3, target: 3, status: COMPLETION.RESOLVED },
			{ label: "Cyclical Points", current: 18_000, target: 18_000, applicable: true, status: COMPLETION.RESOLVED }
		]
	});
	assert.equal(weeklyCompletion("starrail", {
		weeklyBoss: 2,
		weeklyBossLimit: 3,
		rogueScore: 14_000,
		maxScore: 14_000
	}), COMPLETION.PENDING);
	assert.equal(weeklyCompletion("starrail", {
		weeklyBoss: 0,
		weeklyBossLimit: 3,
		rogueScore: 14_000,
		maxScore: 14_000,
		tournUnlocked: false,
		tournScore: 0,
		tournMaxScore: 0,
		gridFightScore: 14_000,
		gridFightTarget: 14_000,
		periodScore: 14_000,
		periodScoreTarget: 14_000
	}), COMPLETION.RESOLVED);
	assert.equal(weeklyCompletion("starrail", {
		weeklyBoss: 0,
		weeklyBossLimit: 3,
		rogueScore: 14_000,
		maxScore: 14_000,
		tournUnlocked: true,
		tournScore: 0,
		tournMaxScore: 0
	}), COMPLETION.UNKNOWN);
	assert.equal(weeklyCompletion("nap", {
		bounty: 0,
		bountyTotal: 8000,
		bountyUnlocked: true,
		bountyHidden: false,
		surveyPoints: 0,
		surveyPointsTotal: 0,
		weeklyTaskPoints: 1050,
		weeklyTaskTarget: 2100,
		weeklyTaskUnlocked: true
	}), COMPLETION.PENDING);
	assert.equal(weeklyCompletion("nap", {
		bounty: 8000,
		bountyTotal: 8000,
		bountyUnlocked: true,
		bountyHidden: false,
		surveyPoints: 0,
		surveyPointsTotal: 0,
		weeklyTaskPoints: 2100,
		weeklyTaskTarget: 2100,
		weeklyTaskUnlocked: true
	}), COMPLETION.RESOLVED);
	assert.equal(weeklyCompletion("nap", {
		bounty: 8000,
		bountyTotal: 8000,
		bountyUnlocked: true,
		bountyHidden: false,
		surveyPoints: 4,
		surveyPointsTotal: 4,
		weeklyTaskPoints: 2100,
		weeklyTaskTarget: 2100,
		weeklyTaskUnlocked: true
	}), COMPLETION.RESOLVED);
	assert.equal(weeklyCompletion("nap", {}), COMPLETION.UNKNOWN);
	assert.equal(weeklyCompletion("genshin", {
		resinDiscount: 0, resinDiscountLimit: 3
	}), COMPLETION.RESOLVED);
	assert.deepEqual(weeklyDetails("nap", {
		bounty: 0,
		bountyTotal: 8000,
		bountyUnlocked: true,
		bountyHidden: false,
		weeklyTaskPoints: 1050,
		weeklyTaskTarget: 2100,
		weeklyTaskUnlocked: true
	}), {
		status: COMPLETION.PENDING,
		components: [
			{ label: "Lost Void Bounty", current: 0, target: 8000, applicable: true, status: COMPLETION.PENDING },
			{ label: "Ridu Weekly", current: 1050, target: 2100, applicable: true, status: COMPLETION.PENDING }
		]
	});
});

test("one delivery failure preserves the full snapshot and does not stop later tasks", async (t) => {
	const now = Date.parse("2026-01-02T00:00:00Z");
	const values = new Map();
	const store = {
		get: async key => values.get(key),
		set: async (key, value) => values.set(key, structuredClone(value))
	};
	const deliveries = [];
	const data = {
		stamina: { currentStamina: 10, maxStamina: 240 },
		dailies: { task: 1, maxTask: 5 },
		weeklies: { bounty: 1, bountyTotal: 2, surveyPoints: 1, surveyPointsTotal: 2 },
		cardSign: "Not Completed",
		assets: { game: "ZZZ" }
	};
	const originalApp = global.app;
	global.app = {
		Date: class extends HoyoDate { static now () { return now; } },
		HoyoLab: { get: () => ({ type: "nap", notes: async () => ({ success: true, observedAt: now, data }) }) },
		Logger: { error: () => {} }
	};
	t.after(() => {
		global.app = originalApp;
	});
	const account = {
		platform: "nap",
		uid: "123",
		timezone: "NA",
		nickname: "Test",
		stamina: { threshold: 200, check: false }
	};
	await runAccount(account, { dailyOffsets: [20]}, new ReminderState(store), {
		store,
		deliver: async (_account, _data, title, description) => {
			deliveries.push({ title, description });
			if (title.includes("Dailies")) {
				throw new Error("transport failed");
			}
		}
	});
	assert.deepEqual(deliveries.map(({ title }) => title), ["Final reminder: Dailies, 9h left", "Final reminder: Howl's News Stand, 9h left"]);
	assert.match(deliveries[0].description, /Reset in 9h 0m/);
	const snapshot = values.get("reminders:snapshot:nap:123");
	assert.equal(snapshot.tasks.dailies.status, COMPLETION.PENDING);
	assert.equal(snapshot.tasks.dailies.deliveryFailure.name, "Error");
	assert.equal(snapshot.tasks.scratchCard.status, COMPLETION.PENDING);
	assert.equal(snapshot.tasks.scratchCard.deliveryFailure, null);
});

test("stamina threshold and full persist independently and rearm only after spending", async (t) => {
	let now = Date.parse("2026-01-02T00:00:00Z");
	let currentStamina = 210;
	const values = new Map();
	const store = {
		get: async key => values.get(key),
		set: async (key, value) => values.set(key, structuredClone(value))
	};
	const deliveries = [];
	const originalApp = global.app;
	global.app = {
		Date: class extends HoyoDate { static now () { return now; } },
		HoyoLab: {
			get: () => ({
				type: "starrail",
				notes: async () => ({
					success: true,
					observedAt: now,
					data: {
						stamina: { currentStamina, maxStamina: 240 },
						dailies: { task: 5, maxTask: 5 },
						weeklies: {},
						assets: { game: "Star Rail" }
					}
				})
			})
		},
		Logger: { error: () => {} }
	};
	t.after(() => {
		global.app = originalApp;
	});
	const account = {
		platform: "starrail",
		uid: "456",
		timezone: "NA",
		nickname: "Test",
		dailiesCheck: false,
		weekliesCheck: false,
		stamina: { threshold: 200, check: true }
	};
	const tick = async () => {
		now += 1000;
		await runAccount(account, { dailyOffsets: [20]}, new ReminderState(store), {
			store,
			deliver: async (_account, _data, title) => deliveries.push(title)
		});
	};

	await tick(); // threshold
	currentStamina = 240;
	await tick(); // full
	await tick(); // simulated restart at full: no duplicate
	currentStamina = 220;
	await tick(); // spend above threshold rearms full only
	currentStamina = 240;
	await tick(); // full again
	currentStamina = 100;
	await tick(); // below threshold rearms both
	currentStamina = 210;
	await tick(); // threshold again

	assert.deepEqual(deliveries, [
		"Stamina Reminder",
		"Stamina Full",
		"Stamina Full",
		"Stamina Reminder"
	]);
});

test("reminder titles number the configured slots and call the last one the final reminder", () => {
	const offsets = [20, 12, 7, 4, 2];
	assert.deepEqual([
		reminderTitle({ task: "Dailies", offsets, rung: 20, minutesRemaining: 20 * 60 - 1 }),
		reminderTitle({ task: "Dailies", offsets, rung: 12, minutesRemaining: 12 * 60 - 1 }),
		reminderTitle({ task: "Dailies", offsets, rung: 7, minutesRemaining: 7 * 60 - 1 }),
		reminderTitle({ task: "Dailies", offsets, rung: 4, minutesRemaining: 4 * 60 - 1 }),
		reminderTitle({ task: "Dailies", offsets, rung: 2, minutesRemaining: 2 * 60 - 1 })
	], [
		"Alert 1/5: Dailies, 20h left",
		"Alert 2/5: Dailies, 12h left",
		"Alert 3/5: Dailies, 7h left",
		"Alert 4/5: Dailies, 4h left",
		"Final reminder: Dailies, 2h left"
	]);
	// The slot comes from the sorted, de-duplicated config, not its written order.
	assert.equal(reminderTitle({ task: "Dailies", offsets: [2, 20, 4, 12, 7, 2], rung: 7, minutesRemaining: 419 }), "Alert 3/5: Dailies, 7h left");
	// A late reminder shows the real time left, and minutes under an hour.
	assert.equal(reminderTitle({ task: "Dailies", offsets, rung: 2, minutesRemaining: 45 }), "Final reminder: Dailies, 45m left");
	assert.equal(reminderTitle({ task: "Dailies", offsets, rung: 12, minutesRemaining: 9 * 60 + 10 }), "Alert 2/5: Dailies, 9h left");
	assert.equal(reminderTitle({ task: "Weeklies", offsets: [3], rung: 3, minutesRemaining: 179 }), "Final reminder: Weeklies, 3h left");
	assert.throws(() => reminderTitle({ task: "Dailies", offsets, rung: 5, minutesRemaining: 60 }), RangeError);
});

test("stamina alerts keep their icons and deadline reminders drop them", () => {
	const base = { game: "Genshin Impact", uid: "800", nickname: "Traveler", region: "America" };
	assert.equal(actionMessage({
		...base,
		title: "Stamina Full",
		description: "Your stamina is full.",
		fields: ["🔋 200/200"]
	}), [
		"📢 Stamina Full",
		"🎮 **Game**: Genshin Impact",
		"🆔 **UID**: 800 Traveler",
		"🌍 **Region**: America",
		"Your stamina is full.",
		"🔋 200/200"
	].join("\n"));
	const deadline = actionMessage({
		...base,
		title: "Alert 1/5: Dailies, 20h left",
		description: "Complete your dailies before reset.",
		fields: ["**Progress**: 1/4"],
		emoji: false
	});
	assert.equal(deadline, [
		"Alert 1/5: Dailies, 20h left",
		"**Game**: Genshin Impact",
		"**UID**: 800 Traveler",
		"**Region**: America",
		"Complete your dailies before reset.",
		"**Progress**: 1/4"
	].join("\n"));
	assert.doesNotMatch(deadline, /\p{Extended_Pictographic}/u);
});

test("a caught-up reminder is numbered by its own slot and sent without icons", async (t) => {
	// NA resets at 04:00 UTC-5, which is 09:00 UTC. At 02:20 UTC there are 6h40m left,
	// so the 20h and 12h slots were missed and the 7h slot is due.
	const now = Date.parse("2026-01-02T02:20:00Z");
	const values = new Map();
	const store = {
		get: async key => values.get(key),
		set: async (key, value) => values.set(key, structuredClone(value))
	};
	const deliveries = [];
	const originalApp = global.app;
	global.app = {
		Date: class extends HoyoDate { static now () { return now; } },
		HoyoLab: {
			get: () => ({
				type: "genshin",
				notes: async () => ({
					success: true,
					observedAt: now,
					data: {
						stamina: { currentStamina: 210, maxStamina: 200 },
						dailies: { task: 1, maxTask: 4 },
						weeklies: {},
						assets: { game: "Genshin Impact" }
					}
				})
			})
		},
		Logger: { error: () => {} }
	};
	t.after(() => {
		global.app = originalApp;
	});
	const account = {
		platform: "genshin",
		uid: "800",
		timezone: "NA",
		nickname: "Traveler",
		weekliesCheck: false
	};
	await runAccount(account, { dailyOffsets: [20, 12, 7, 4, 2]}, new ReminderState(store), {
		store,
		deliver: async (_account, _data, title, _description, options) => {
			deliveries.push({ title, options });
		}
	});
	assert.deepEqual(deliveries, [{
		title: "Alert 3/5: Dailies, 7h left",
		options: { fields: ["**Progress**: 1/4"], emoji: false, quiet: false, titleOnly: false }
	}]);
});

test("the first two reminders are quiet and the final one is its title alone", () => {
	const offsets = [20, 12, 7, 4, 2];
	const fields = ["**Progress**: 300/500"];
	assert.deepEqual(offsets.map(rung => reminderDelivery({ offsets, rung, fields })), [
		{ fields, emoji: false, quiet: true, titleOnly: false },
		{ fields, emoji: false, quiet: true, titleOnly: false },
		{ fields, emoji: false, quiet: false, titleOnly: false },
		{ fields, emoji: false, quiet: false, titleOnly: false },
		{ fields, emoji: false, quiet: false, titleOnly: true }
	]);
	// A single reminder is the final one, so it is never quiet.
	assert.deepEqual(reminderDelivery({ offsets: [3], rung: 3 }), { fields: undefined, emoji: false, quiet: false, titleOnly: true });
});

test("quiet reminders reach Telegram without sound and never make a silent chat loud", async (t) => {
	t.mock.method(global, "setInterval", () => 0);
	const requests = [];
	const originalApp = global.app;
	global.app = {
		Utils: new Utils(),
		Got: async (_name, request) => {
			requests.push(request.json);
			return { body: { ok: true } };
		}
	};
	t.after(() => {
		global.app = originalApp;
	});
	const loudChat = new Telegram({ id: 4, chatId: 1, token: "a", disableNotification: false });
	const silentChat = new Telegram({ id: 2, chatId: 2, token: "b", disableNotification: true });
	const account = { uid: "800", nickname: "Trailblazer" };
	const data = { assets: { game: "Honkai: Star Rail" } };
	const base = { account, data, region: "America", description: "Complete your dailies before reset.", emoji: false };

	const quiet = actionPayload({ ...base, title: "Alert 1/5: Dailies, 20h left", fields: ["**Progress**: 0/500"], quiet: true });
	const loud = actionPayload({ ...base, title: "Alert 3/5: Dailies, 7h left", fields: ["**Progress**: 0/500"]});
	const final = actionPayload({ ...base, title: "Final reminder: Dailies, 2h left", fields: ["**Progress**: 0/500"], titleOnly: true });

	await sendPayload(loudChat, quiet);
	await sendPayload(loudChat, loud);
	await sendPayload(loudChat, final);
	await sendPayload(silentChat, loud);

	assert.deepEqual(requests.map(json => json.disable_notification), [true, false, false, true]);
	assert.match(requests[0].text, /^Alert 1\/5: Dailies, 20h left\n\*\*Game\*\*/);
	assert.equal(requests[2].text, "Final reminder: Dailies, 2h left");
	assert.equal(final.webhook.message.title, "Final reminder: Dailies, 2h left");
	assert.equal(final.webhook.message.description, undefined);
	assert.equal(final.webhook.message.fields, undefined);
});

test("reminders stop once the dailies are done", async (t) => {
	let now;
	let score = 100;
	const values = new Map();
	const store = {
		get: async key => values.get(key),
		set: async (key, value) => values.set(key, structuredClone(value))
	};
	const deliveries = [];
	const originalApp = global.app;
	global.app = {
		Date: class extends HoyoDate { static now () { return now; } },
		HoyoLab: {
			get: () => ({
				type: "starrail",
				notes: async () => ({
					success: true,
					observedAt: now,
					data: {
						stamina: { currentStamina: 10, maxStamina: 240 },
						dailies: { task: score, maxTask: 500 },
						weeklies: {},
						assets: { game: "Honkai: Star Rail" }
					}
				})
			})
		},
		Logger: { error: () => {} }
	};
	t.after(() => {
		global.app = originalApp;
	});
	const account = {
		platform: "starrail",
		uid: "800",
		timezone: "NA",
		nickname: "Trailblazer",
		weekliesCheck: false,
		stamina: { threshold: 200, check: false }
	};
	const state = new ReminderState(store);
	// NA resets at 09:00 UTC. Run the cron every two minutes for a whole day.
	const start = Date.parse("2026-01-01T09:00:00Z");
	for (now = start; now < start + 24 * 3_600_000; now += 120_000) {
		// Finish the dailies between the 12h and 7h reminders.
		if (now >= Date.parse("2026-01-01T23:00:00Z")) {
			score = 500;
		}
		await runAccount(account, { dailyOffsets: [20, 12, 7, 4, 2]}, state, {
			store,
			deliver: async (_account, _data, title) => deliveries.push(title)
		});
	}
	assert.deepEqual(deliveries, ["Alert 1/5: Dailies, 20h left", "Alert 2/5: Dailies, 12h left"]);
});
