// The content box of a rendered page: the smallest rectangle holding every pixel that
// isn't near-white. Measured in the render worker from previews, for the smart fit
// commands (fit_to_page_width_smart, goto_left_smart, ...).

/** [x0, y0, x1, y1] in pixels (end exclusive), or null for a blank page. */
export type Box = [number, number, number, number];

export function contentBox(d: Uint8ClampedArray, w: number, h: number): Box | null {
	let x0 = w;
	let y0 = h;
	let x1 = -1;
	let y1 = -1;
	for (let y = 0; y < h; y++) {
		let row = y * w * 4;
		for (let x = 0; x < w; x++, row += 4) {
			if (d[row] < 235 || d[row + 1] < 235 || d[row + 2] < 235) {
				if (x < x0) x0 = x;
				if (x > x1) x1 = x;
				if (y < y0) y0 = y;
				y1 = y;
			}
		}
	}
	return x1 < 0 ? null : [x0, y0, x1 + 1, y1 + 1];
}
