const {
	COMPLETION,
	classifyCompletion,
	getPeriod
} = require("../../object/deadline-reminder.js");
const ReminderState = require("../../object/reminder-state.js");
const reminderStore = require("../../singleton/reminder-store.js");
const { NotificationClass, dispatchNotification } = require("../../singleton/notification-dispatch.js");

const TWO_MINUTES = 120_000;
let running = false;

const cacheAdapter = reminderStore;

const serverOffset = (account) => {
	const configured = account.serverRegion ?? account.timezone;
	const offset = typeof configured === "string"
		? app.Date.REGION_OFFSETS[configured.toUpperCase()]
		: Number(configured);
	if (!Number.isFinite(offset)) {
		throw new TypeError(`No valid server region for ${account.platform}/${account.uid}`);
	}
	return offset;
};

const validProgress = (current, maximum) => typeof current === "number"
	&& typeof maximum === "number" && Number.isFinite(current)
	&& Number.isFinite(maximum) && maximum > 0 && current >= 0 && current <= maximum;

const validTargetProgress = (current, target) => typeof current === "number"
	&& typeof target === "number" && Number.isFinite(current)
	&& Number.isFinite(target) && target > 0 && current >= 0;

const aggregateCompletion = statuses => statuses.includes(COMPLETION.PENDING)
	? COMPLETION.PENDING
	: (statuses.length > 0 && statuses.every(status => status === COMPLETION.RESOLVED)
		? COMPLETION.RESOLVED
		: COMPLETION.UNKNOWN);

const freshStatus = (status, observedAt, now, period) => observedAt >= period.startAt.getTime()
	&& observedAt <= now && now - observedAt <= TWO_MINUTES
	? status
	: COMPLETION.UNKNOWN;

const targetComponent = (label, current, target, applicable) => {
	let status = COMPLETION.UNKNOWN;
	if (applicable === false) {
		status = COMPLETION.RESOLVED;
	}
	else if (applicable === true && validTargetProgress(current, target)) {
		status = current >= target ? COMPLETION.RESOLVED : COMPLETION.PENDING;
	}
	return { label, current, target, applicable, status };
};

const weeklyDetails = (type, weeklies) => {
	if (!weeklies || typeof weeklies !== "object") {
		return { status: COMPLETION.UNKNOWN, components: []};
	}
	let components = [];
	if (type === "starrail") {
		components = [
			{
				label: "Echo of War",
				current: validProgress(weeklies.weeklyBoss, weeklies.weeklyBossLimit)
					? weeklies.weeklyBossLimit - weeklies.weeklyBoss
					: weeklies.weeklyBoss,
				target: weeklies.weeklyBossLimit,
				status: validProgress(weeklies.weeklyBoss, weeklies.weeklyBossLimit)
					? (weeklies.weeklyBoss === 0 ? COMPLETION.RESOLVED : COMPLETION.PENDING)
					: COMPLETION.UNKNOWN
			},
			// 4.2 merged SU (including DU) and Currency Wars into this one track.
			// https://www.hoyolab.com/article/44548609
			targetComponent("Cyclical Points", weeklies.periodScore, weeklies.periodScoreTarget, true)
		];
	}
	else if (type === "nap") {
		const bountyApplicable = weeklies.bountyUnlocked === false || weeklies.bountyHidden === true
			? false
			: (weeklies.bountyUnlocked === true && weeklies.bountyHidden === false ? true : undefined);
		components = [
			targetComponent("Lost Void Bounty", weeklies.bounty, weeklies.bountyTotal, bountyApplicable),
			// 1.4 removed weekly Investigation Points; they are not another task.
			// https://www.hoyolab.com/article/35654082
			targetComponent("Ridu Weekly", weeklies.weeklyTaskPoints, weeklies.weeklyTaskTarget, weeklies.weeklyTaskUnlocked)
		];
	}
	else if (type === "genshin") {
		components = [{
			label: "Weekly Boss Discounts",
			current: validProgress(weeklies.resinDiscount, weeklies.resinDiscountLimit)
				? weeklies.resinDiscountLimit - weeklies.resinDiscount
				: weeklies.resinDiscount,
			target: weeklies.resinDiscountLimit,
			status: validProgress(weeklies.resinDiscount, weeklies.resinDiscountLimit)
				? (weeklies.resinDiscount === 0 ? COMPLETION.RESOLVED : COMPLETION.PENDING)
				: COMPLETION.UNKNOWN
		}];
	}
	return { status: aggregateCompletion(components.map(({ status }) => status)), components };
};

const weeklyCompletion = (type, weeklies) => weeklyDetails(type, weeklies).status;

// Builds the Telegram text of one Action notification.
// Deadline reminders pass emoji: false; stamina alerts keep the original icons.
const actionMessage = ({ title, game, uid, nickname, region, description, fields = [], emoji = true }) => {
	const icon = symbol => (emoji ? `${symbol} ` : "");
	const message = [
		`${icon("📢")}${title}`,
		`${icon("🎮")}**Game**: ${game}`,
		`${icon("🆔")}**UID**: ${uid} ${nickname}`,
		`${icon("🌍")}**Region**: ${region}`,
		description,
		...fields
	].join("\n");
	return message;
};

// Builds what each platform is sent for one Action notification.
// quiet asks Telegram to deliver without sound. It can only make a message
// quieter: a chat configured with disableNotification stays silent either way.
// titleOnly sends the title line alone, with no game, account or progress lines.
const actionPayload = ({ account, data, region, title, description, fields = [], emoji = true, quiet = false, titleOnly = false }) => {
	const text = titleOnly
		? title
		: actionMessage({
			title,
			game: data.assets.game,
			uid: account.uid,
			nickname: account.nickname,
			region,
			description,
			fields,
			emoji
		});
	const telegram = app.Utils.escapeCharacters(text);
	const embed = titleOnly
		? {
			color: data.assets.color,
			title,
			timestamp: new Date(),
			footer: { text: title, icon_url: data.assets.logo }
		}
		: {
			color: data.assets.color,
			title,
			description,
			fields: fields.map((value, index) => ({ name: `Status ${index + 1}`, value, inline: true })),
			timestamp: new Date(),
			footer: { text: title, icon_url: data.assets.logo }
		};
	return {
		telegram: quiet ? { message: telegram, options: { disable_notification: true } } : telegram,
		webhook: {
			message: embed,
			options: webhook => ({
				content: webhook.createUserMention(account.discord),
				author: data.assets.author,
				icon: data.assets.logo
			})
		}
	};
};

const sendAction = async (account, data, title, description, options = {}) => {
	const region = app.HoyoLab.getRegion(account.region);
	const payload = actionPayload({ ...options, account, data, region, title, description });
	const results = await dispatchNotification(NotificationClass.Action, payload, account);
	if (!Array.isArray(results) || results.length === 0 || results.some(result => result !== true)) {
		throw new Error("No Action platform confirmed notification delivery");
	}
};

const formatTimeLeft = (minutesRemaining) => {
	if (minutesRemaining < 60) {
		return `${minutesRemaining}m left`;
	}
	return `${Math.round(minutesRemaining / 60)}h left`;
};

// How deadline reminders look and sound. These are design choices, kept in one
// place so they are easy to change. slot counts from 1 at the earliest reminder;
// the last slot is the final reminder.
// - title: the wording of each reminder's title.
// - quietSlots: this many early reminders arrive without sound. The final
//   reminder always uses the chat's normal sound setting.
// - finalTitleOnly: the final reminder is its title line alone, so it looks
//   different from the others at a glance.
const REMINDER_STYLE = {
	title: {
		numbered: ({ slot, total, task, timeLeft }) => `Alert ${slot}/${total}: ${task}, ${timeLeft}`,
		final: ({ task, timeLeft }) => `Final reminder: ${task}, ${timeLeft}`
	},
	quietSlots: 2,
	finalTitleOnly: true
};

// The slot is the reminder's position in the configured offsets, earliest
// first, not a count of messages sent: a skipped or caught-up slot still shows
// its true position.
const reminderSlot = ({ offsets, rung }) => {
	const slots = [...new Set(offsets)].sort((a, b) => b - a);
	const slot = slots.indexOf(rung) + 1;
	if (slot === 0) {
		throw new RangeError(`Reminder rung ${rung} is not one of the configured offsets`);
	}
	return { slot, total: slots.length, final: slot === slots.length };
};

// The time is the real time left, which can be less than the slot's offset
// when a reminder fires late.
const reminderTitle = ({ task, offsets, rung, minutesRemaining }) => {
	const { slot, total, final } = reminderSlot({ offsets, rung });
	const parts = { slot, total, task, timeLeft: formatTimeLeft(minutesRemaining) };
	return final ? REMINDER_STYLE.title.final(parts) : REMINDER_STYLE.title.numbered(parts);
};

const reminderDelivery = ({ offsets, rung, fields }) => {
	const { slot, final } = reminderSlot({ offsets, rung });
	return {
		fields,
		emoji: false,
		quiet: !final && slot <= REMINDER_STYLE.quietSlots,
		titleOnly: final && REMINDER_STYLE.finalTitleOnly
	};
};

const evaluateTask = async ({ state, account, data, now, task, period, offsets, completion, description, fields, deliver = sendAction }) => {
	const outcome = await state.evaluate({
		scope: { game: account.platform, account: String(account.uid), task, serverPeriod: period.id },
		now,
		resetAt: period.resetAt,
		offsetHours: offsets,
		completion
	});
	if (outcome.rung === null) {
		return;
	}
	const minutesRemaining = Math.max(0, Math.ceil((period.resetAt.getTime() - now) / 60_000));
	const remaining = `${Math.floor(minutesRemaining / 60)}h ${minutesRemaining % 60}m`;
	const title = reminderTitle({ task, offsets, rung: outcome.rung, minutesRemaining });
	const options = reminderDelivery({ offsets, rung: outcome.rung, fields });
	await deliver(account, data, title, `${description}\nReset in ${remaining} (${period.resetAt.toISOString().replace("T", " ").replace(".000Z", " UTC")}).`, options);
	await state.commitDelivery(outcome.delivery);
};

const updateStamina = async ({ account, data, observedAt, now, store = cacheAdapter, deliver = sendAction }) => {
	const stamina = data.stamina;
	const current = stamina?.currentStamina;
	const maximum = stamina?.maxStamina;
	const threshold = account.stamina?.threshold;
	if (typeof current !== "number" || typeof maximum !== "number" || typeof threshold !== "number"
		|| !Number.isFinite(current) || !Number.isFinite(maximum) || maximum <= 0
		|| current < 0 || current > maximum || !Number.isFinite(threshold)) {
		return;
	}
	if (!Number.isFinite(observedAt) || observedAt > now || now - observedAt > TWO_MINUTES) {
		return;
	}
	const key = `stamina-reminder:${JSON.stringify([account.platform, String(account.uid)])}`;
	const stored = await store.get(key) ?? { thresholdArmed: true, fullArmed: true };
	const state = { ...stored };
	if (current < threshold) {
		state.thresholdArmed = true;
	}
	if (current < maximum) {
		state.fullArmed = true;
	}
	await store.set(key, state);

	if (account.stamina?.check === false) {
		return;
	}
	if (current === maximum && state.fullArmed) {
		await deliver(account, data, "Stamina Full", "Your stamina is full.", { fields: [`🔋 ${Math.floor(current)}/${maximum}`]});
		state.fullArmed = false;
		state.thresholdArmed = false;
		await store.set(key, state);
	}
	else if (current >= threshold && state.thresholdArmed) {
		await deliver(account, data, "Stamina Reminder", "Your stamina reached its threshold.", { fields: [`🔋 ${Math.floor(current)}/${maximum}`]});
		state.thresholdArmed = false;
		await store.set(key, state);
	}
};

const runAccount = async (account, reminders, state, { store = cacheAdapter, deliver = sendAction } = {}) => {
	const platform = app.HoyoLab.get(account.platform);
	const notes = await platform.notes(account, { fresh: true });
	if (notes.success !== true || !Number.isFinite(notes.observedAt)) {
		throw new Error("Fresh notes were unavailable");
	}
	const { data, observedAt } = notes;
	const now = app.Date.now();
	const dailyPeriod = getPeriod({ now, serverOffsetMinutes: serverOffset(account), kind: "daily" });
	const weeklyPeriod = getPeriod({ now, serverOffsetMinutes: serverOffset(account), kind: "weekly" });
	const dailyCompletion = classifyCompletion({
		current: data.dailies?.task,
		maximum: data.dailies?.maxTask,
		observedAt,
		now,
		maxAgeMs: TWO_MINUTES,
		minObservedAt: dailyPeriod.startAt
	});
	const scratchStatus = account.platform === "nap"
		? freshStatus(data.cardSign === "Completed"
			? COMPLETION.RESOLVED
			: (data.cardSign === "Not Completed" ? COMPLETION.PENDING : COMPLETION.UNKNOWN), observedAt, now, dailyPeriod)
		: null;
	const weekly = weeklyDetails(platform.type, data.weeklies);
	const weeklyStatus = freshStatus(weekly.status, observedAt, now, weeklyPeriod);
	const weeklyComponents = weekly.components.map(component => ({
		...component,
		status: freshStatus(component.status, observedAt, now, weeklyPeriod)
	}));
	const snapshot = {
		observedAt,
		lastAttemptAt: now,
		lastFailure: null,
		stamina: data.stamina && {
			current: data.stamina.currentStamina,
			maximum: data.stamina.maxStamina,
			deliveryFailure: null
		},
		tasks: {}
	};
	if (account.dailiesCheck !== false) {
		snapshot.tasks.dailies = {
			period: dailyPeriod.id,
			deadline: dailyPeriod.resetAt.toISOString(),
			status: dailyCompletion.status,
			deliveryFailure: null
		};
	}
	if (account.platform === "nap") {
		snapshot.tasks.scratchCard = {
			period: dailyPeriod.id,
			deadline: dailyPeriod.resetAt.toISOString(),
			status: scratchStatus,
			deliveryFailure: null
		};
	}
	if (account.weekliesCheck !== false) {
		snapshot.tasks.weeklies = {
			period: weeklyPeriod.id,
			deadline: weeklyPeriod.resetAt.toISOString(),
			status: weeklyStatus,
			components: weeklyComponents,
			deliveryFailure: null
		};
	}
	const snapshotKey = `reminders:snapshot:${account.platform}:${account.uid}`;
	await store.set(snapshotKey, snapshot);

	const attempt = async (task, operation) => {
		try {
			await operation();
		}
		catch (e) {
			const target = task === "stamina" ? snapshot.stamina : snapshot.tasks[task];
			if (target) {
				target.deliveryFailure = { name: e.name ?? "Error", code: e.code ?? null };
			}
			app.Logger.error("Cron:DeadlineReminders", `Account ${account.platform}/${account.uid} ${task} delivery failed`);
		}
	};

	await attempt("stamina", async () => await updateStamina({ account, data, observedAt, now, store, deliver }));
	if (account.dailiesCheck !== false) {
		await attempt("dailies", async () => await evaluateTask({
			state,
			account,
			data,
			task: "Dailies",
			now,
			period: dailyPeriod,
			offsets: reminders.dailyOffsets,
			completion: dailyCompletion,
			description: "Complete your dailies before reset.",
			fields: [`**Progress**: ${data.dailies?.task}/${data.dailies?.maxTask}`],
			deliver
		}));
	}
	if (account.platform === "nap") {
		await attempt("scratchCard", async () => await evaluateTask({
			state,
			account,
			data,
			task: "Howl's News Stand",
			now,
			period: dailyPeriod,
			offsets: reminders.dailyOffsets,
			completion: { status: scratchStatus },
			description: "Scratch today's News Stand card.",
			deliver
		}));
	}
	if (Array.isArray(reminders.weeklyOffsets) && account.weekliesCheck !== false) {
		await attempt("weeklies", async () => await evaluateTask({
			state,
			account,
			data,
			task: "Weeklies",
			now,
			period: weeklyPeriod,
			offsets: reminders.weeklyOffsets,
			completion: { status: weeklyStatus },
			description: "Complete your weeklies before Monday reset.",
			deliver
		}));
	}
	await store.set(snapshotKey, snapshot);
};

const run = async () => {
	const reminders = app.Config.get("reminders");
	if (reminders?.enabled !== true || running) {
		return;
	}
	running = true;
	try {
		const dailyOffsets = reminders.dailyOffsets ?? [20, 12, 7, 4, 2];
		const config = { ...reminders, dailyOffsets };
		const state = new ReminderState(cacheAdapter);
		// eslint-disable-next-line object-curly-spacing
		const accounts = app.HoyoLab.getActiveAccounts({ blacklist: ["honkai", "tot"] });
		for (const account of accounts) {
			try {
				await runAccount(account, config, state);
			}
			catch (e) {
				app.Logger.error("Cron:DeadlineReminders", `Account ${account.platform}/${account.uid} failed during reminder evaluation`);
				const snapshotKey = `reminders:snapshot:${account.platform}:${account.uid}`;
				const previous = await cacheAdapter.get(snapshotKey) ?? {};
				await cacheAdapter.set(snapshotKey, {
					...previous,
					lastAttemptAt: app.Date.now(),
					lastFailure: {
						name: e.name ?? "Error",
						code: e.code ?? null
					}
				});
			}
		}
	}
	finally {
		running = false;
	}
};

module.exports = {
	name: "deadline-reminders",
	expression: "*/2 * * * *",
	description: "Checks fresh game state and sends deadline-relative reminders.",
	code: run,
	actionMessage,
	actionPayload,
	reminderDelivery,
	reminderTitle,
	runAccount,
	reminderStore,
	serverOffset,
	weeklyCompletion,
	weeklyDetails
};
