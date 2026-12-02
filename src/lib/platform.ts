// Safari deletes a site's storage after seven days without a visit (OPFS included).
// There is no feature to detect that policy, so Safari is detected from the user
// agent, for that purpose only.
export function isSafari(): boolean {
	const ua = navigator.userAgent;
	return /Safari\//.test(ua) && !/(Chrome|Chromium|CriOS|Edg|OPR|Firefox|FxiOS)\//.test(ua);
}

/** Running as an installed app (Dock, home screen), not in a tab. */
export function isStandalone(): boolean {
	return matchMedia('(display-mode: standalone)').matches || (navigator as unknown as { standalone?: boolean }).standalone === true;
}
