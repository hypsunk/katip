const FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;

export interface CliSpinnerProgress {
	completed?: number;
	total?: number;
	detail?: string;
}

export interface CliSpinnerControls {
	update: (next: CliSpinnerProgress) => void;
}

function canAnimateStderr(): boolean {
	if (!process.stderr.isTTY) return false;
	if (process.env.NO_COLOR !== undefined) return false;
	if (process.env.KATIP_NO_ANIM === "1") return false;
	if ((process.env.TERM ?? "").toLowerCase() === "dumb") return false;
	return true;
}

export async function withCliSpinner<T>(
	label: string,
	task: (controls: CliSpinnerControls) => Promise<T>,
): Promise<T> {
	if (!canAnimateStderr()) {
		return task({ update: () => {} });
	}
	const startedAt = Date.now();
	let frame = 0;
	let completed: number | undefined;
	let total: number | undefined;
	let detail: string | undefined;

	const render = () => {
		const elapsedSec = Math.floor((Date.now() - startedAt) / 1000);
		const parts = [label];
		if (typeof completed === "number" && typeof total === "number" && total > 0) {
			parts.push(`${Math.min(completed, total)}/${total}`);
		}
		if (detail) parts.push(detail);
		parts.push(`${elapsedSec} sn`);
		process.stderr.write(`\r\x1b[2K${FRAMES[frame]} ${parts.join(" · ")}`);
	};

	const timer = setInterval(() => {
		frame = (frame + 1) % FRAMES.length;
		render();
	}, 90);
	render();

	try {
		return await task({
			update(next) {
				if (next.completed !== undefined) completed = next.completed;
				if (next.total !== undefined) total = next.total;
				if (next.detail !== undefined) detail = next.detail;
				render();
			},
		});
	} finally {
		clearInterval(timer);
		process.stderr.write("\r\x1b[2K");
	}
}
