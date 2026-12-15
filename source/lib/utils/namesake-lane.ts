// The lane a ticket from another board lands in, by its own lane's name. Pure,
// so the browser asks it too.
export const namesakeLane = <L extends {title: string}>(
	lanes: readonly L[],
	title: string | null | undefined,
): L | undefined => {
	const key = title?.trim().toLowerCase();

	return key
		? lanes.find(lane => lane.title.trim().toLowerCase() === key)
		: undefined;
};
