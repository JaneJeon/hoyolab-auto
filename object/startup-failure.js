const { redactUrl } = require("./redact.js");

/**
 * Describes an error that stopped startup, for one log line.
 *
 * Only the stack (or name and message), never the error object itself. Node's
 * default crash report inspects the whole error, and a got request error keeps
 * its request options as an own property, Cookie header included. Startup runs
 * before the process-level handlers in index.js exist, so a network failure
 * during account login used to print the full cookie to the container logs.
 *
 * A value that is not an Error is described by its type alone, because it
 * could be anything, including an object holding a credential.
 */
const describeStartupFailure = (err) => {
	if (!(err instanceof globalThis.Error)) {
		return `Startup failed: a non-Error value of type ${typeof err} was thrown`;
	}

	const text = err.stack ?? `${err.name}: ${err.message}`;
	return redactUrl(`Startup failed: ${text}`);
};

module.exports = {
	describeStartupFailure
};
