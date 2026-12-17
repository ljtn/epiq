import {RefObject, useLayoutEffect} from 'react';

// Tall enough for a long text, short enough to keep what is around it in view.
export const AUTO_GROW_MAX_HEIGHT = 480;

// A textarea as tall as its text, so a long one is written without hunting
// for the resize handle. Past `maxHeight` it scrolls instead.
export const useAutoGrow = (
	ref: RefObject<HTMLTextAreaElement | null>,
	value: string,
	{active = true, maxHeight}: {active?: boolean; maxHeight?: number} = {},
) => {
	useLayoutEffect(() => {
		const el = ref.current;
		// A hidden box measures nothing; it keeps the height it was shown at.
		if (!active || !el || el.getClientRects().length === 0) return;

		// Measuring collapses the field. Its parent keeps its height meanwhile, or
		// whatever scrolls around them gets shorter and is clamped off its end;
		// only some browsers' scroll anchoring undoes that.
		const parent = el.parentElement;
		const parentMinHeight = parent?.style.minHeight ?? '';
		if (parent) {
			parent.style.minHeight = `${parent.getBoundingClientRect().height}px`;
		}

		el.style.height = 'auto';
		const content = el.scrollHeight;

		const capped = maxHeight !== undefined && content > maxHeight;
		el.style.height = `${capped ? maxHeight : content}px`;
		el.style.overflowY = capped ? 'auto' : 'hidden';
		if (parent) parent.style.minHeight = parentMinHeight;
	}, [ref, value, active, maxHeight]);
};
