const MIN_NODE_VERSION = "22.22.0";
const PREFERRED_NODE_MAJOR = 24;

function parseNodeVersion(version) {
	const [major = "0", minor = "0", patch = "0"] = version.replace(/^v/, "").split(".");
	return {
		major: Number.parseInt(major, 10) || 0,
		minor: Number.parseInt(minor, 10) || 0,
		patch: Number.parseInt(patch, 10) || 0,
	};
}

function compareNodeVersions(left, right) {
	if (left.major !== right.major) return left.major - right.major;
	if (left.minor !== right.minor) return left.minor - right.minor;
	return left.patch - right.patch;
}

function isSupportedNodeVersion(version = process.versions.node) {
	return compareNodeVersions(parseNodeVersion(version), parseNodeVersion(MIN_NODE_VERSION)) >= 0;
}

function getUnsupportedNodeVersionLines(version = process.versions.node) {
	const isWindows = process.platform === "win32";
	return [
		`KATIP için Node.js ${MIN_NODE_VERSION} veya üstü gereklidir (algılanan: ${version}).`,
		isWindows
			? "Desteklenen Node.js sürümünü https://nodejs.org adresinden kurun."
			: `Desteklenen Node.js sürümüne geçin: nvm install ${PREFERRED_NODE_MAJOR} && nvm use ${PREFERRED_NODE_MAJOR}`,
		"Ardından yerel kaynak deposunda npm install, npm run build ve npm link komutlarını çalıştırın.",
		"Kaynak deposu: https://github.com/hypsunk/katip",
	];
}

if (!isSupportedNodeVersion()) {
	for (const line of getUnsupportedNodeVersionLines()) {
		console.error(line);
	}
	process.exit(1);
}
