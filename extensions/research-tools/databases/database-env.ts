import { readEnvFallbackValue } from "../../../dist/config/env-file.js";

/**
 * Reads a database setting or API key from `process.env`, falling back to
 * `~/.katip/.env` when the variable is not already present in the environment.
 */
export function readDatabaseEnv(key: string): string | undefined {
	const value = readEnvFallbackValue(key, process.env)?.trim();
	return value && value.length > 0 ? value : undefined;
}
