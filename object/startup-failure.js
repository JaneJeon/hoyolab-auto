const { redactUrl } = require("./redact.js");

/**
 * Describes an error for one log line: an error that stopped startup, or one
 * that reached a process-level handler later.
 *
 * Only the stack (or name and message), never the error object itself. Node's
 * default crash report inspects the whole error, and a got request error keeps
 * its request options as an own property, Cookie header included. Startup runs
 * before the process-level handlers exist, so a network failure during account
 * login used to print the full cookie to the container logs.
 *
 * The text still goes through redactUrl, because a message can carry a URL: got
 * puts the full request URL in a ParseError's message, and a Telegram URL holds
 * the bot token.
 *
 * A value that is not an Error is described by its type alone, because it
 * could be anything, including an object holding a credential.
 */
const describeFailure = (label, err) => {
	if (!(err instanceof globalThis.Error)) {
		return `${label}: a non-Error value of type ${typeof err} was thrown`;
	}

	const text = err.stack ?? `${err.name}: ${err.message}`;
	return redactUrl(`${label}: ${text}`);
};

const describeStartupFailure = (err) => describeFailure("Startup failed", err);

/**
 * Logs every rejection and exception that nothing else caught, at error level
 * so it reaches logs/error.log, through describeFailure.
 *
 * `Error` in index.js is the project's custom class, so an `instanceof` gate
 * there silently dropped every native TypeError and SyntaxError, which is
 * exactly what a broken cron throws. Every Error is logged here.
 */
const installFailureHandlers = (target, logger) => {
	target.on("unhandledRejection", (reason) => {
		logger.error("Client", describeFailure("Unhandled promise rejection", reason));
	});

	target.on("uncaughtException", (err) => {
		logger.error("Client", describeFailure("Uncaught exception", err));
	});
};

module.exports = {
	describeFailure,
	describeStartupFailure,
	installFailureHandlers
};
