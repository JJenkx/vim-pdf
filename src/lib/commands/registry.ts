// Every command the app knows: Sioyek's names (so a ported keys config mostly just
// works) plus a few app-level ones behind the leader. One table feeds the command
// palette, the key hint popup and config validation.

export interface CommandDef {
	desc: string;
	/** Takes a following character, like set_mark + letter. */
	symbol?: boolean;
	/** Planned but not built yet: the phase it is scheduled for. */
	later?: number | 'dropped';
}

const C = (desc: string, extra: Partial<CommandDef> = {}): CommandDef => ({ desc, ...extra });

export const COMMANDS: Record<string, CommandDef> = {
	// Navigation
	goto_beginning: C('Go to the first page (with a count: go to that page)'),
	goto_end: C('Go to the last page'),
	goto_page_with_page_number: C('Go to a page number'),
	next_page: C('Next page'),
	previous_page: C('Previous page'),
	screen_down: C('Down one screen'),
	screen_up: C('Up one screen'),
	move_down: C('Scroll down'),
	move_up: C('Scroll up'),
	move_left: C('Scroll left'),
	move_right: C('Scroll right'),
	move_visual_mark_down: C('Scroll down (ruler not built; same as move_down)'),
	move_visual_mark_up: C('Scroll up (ruler not built; same as move_up)'),
	goto_top_of_page: C('Top of the current page'),
	goto_bottom_of_page: C('Bottom of the current page'),
	goto_left: C('Align with the page’s left edge'),
	goto_right: C('Align with the page’s right edge'),
	goto_left_smart: C('Align with the left edge of the text'),
	goto_right_smart: C('Align with the right edge of the text'),

	// History
	prev_state: C('Back in the jump history'),
	next_state: C('Forward in the jump history'),
	pop_state: C('Back, discarding the current state'),

	// Zoom and fit
	zoom_in: C('Zoom in'),
	zoom_out: C('Zoom out'),
	zoom_in_cursor: C('Zoom in at the mouse cursor'),
	zoom_out_cursor: C('Zoom out at the mouse cursor'),
	fit_to_page_width: C('Fit page width'),
	fit_to_page_width_smart: C('Fit the text width (ignores margins)'),
	fit_to_page_height: C('Fit page height'),
	fit_to_page_height_smart: C('Fit the text height (ignores margins)'),
	fit_to_page_width_ratio: C('Fit a ratio of the screen width'),
	rotate_clockwise: C('Rotate clockwise'),
	rotate_counterclockwise: C('Rotate counterclockwise'),

	// Table of contents
	goto_toc: C('Table of contents'),
	next_chapter: C('Next chapter'),
	prev_chapter: C('Previous chapter'),

	// Marks
	set_mark: C('Set a mark (lowercase: this document; uppercase: global)', { symbol: true }),
	goto_mark: C('Jump to a mark', { symbol: true }),

	// Display
	toggle_dark_mode: C('Toggle dark mode'),
	toggle_custom_color: C('Toggle custom colours'),
	toggle_presentation_mode: C('Toggle presentation mode'),
	toggle_statusbar: C('Toggle the status bar'),
	toggle_scrollbar: C('Toggle the scroll bar'),
	toggle_fullscreen: C('Toggle full screen'),
	toggle_fastread: C('Toggle fast read (word endings fade so their beginnings guide the eye)'),

	// Files
	open_document: C('Open a file'),
	open_prev_doc: C('Library: recent documents'),
	open_last_document: C('Switch to the previous document'),
	reload: C('Reload from storage'),
	enter_password: C('Enter the document password (reopens the document)'),
	close_document: C('Close the document (it stays in the library)'),
	delete_document: C('Delete the document and its data from the library'),
	open_recent_1: C('Most recent document 1'),
	open_recent_2: C('Most recent document 2'),
	open_recent_3: C('Most recent document 3'),
	open_recent_4: C('Most recent document 4'),
	open_recent_5: C('Most recent document 5'),
	open_recent_6: C('Most recent document 6'),
	open_recent_7: C('Most recent document 7'),
	open_recent_8: C('Most recent document 8'),
	open_recent_9: C('Most recent document 9'),

	// App
	command: C('Command palette'),
	keys_user: C('Edit key bindings'),
	prefs_user: C('Edit preferences'),
	keys: C('Show the default key bindings'),
	prefs: C('Show the default preferences'),
	quit: C('Close the document'),
	copy: C('Copy selection'),

	// Search, annotations, portals, smart jump
	search: C('Search'),
	regex_search: C('Regex search'),
	chapter_search: C('Search in this chapter'),
	next_item: C('Next search result'),
	previous_item: C('Previous search result'),
	library_search: C('Search every stored PDF (words, highlights, bookmarks)'),
	toggle_grid: C('Toggle the tiled grid view'),
	grid_left: C('Grid: previous page'),
	grid_right: C('Grid: next page'),
	grid_down: C('Grid: down a row'),
	grid_up: C('Grid: up a row'),
	grid_open: C('Grid: open the outlined page in one column'),
	add_bookmark: C('Add a bookmark'),
	delete_bookmark: C('Delete a bookmark'),
	goto_bookmark: C('Bookmarks in this document'),
	goto_bookmark_g: C('Bookmarks in every document'),
	add_highlight: C('Highlight the selection with a type a-z (or retype the selected highlight)', { symbol: true }),
	delete_highlight: C('Delete a highlight'),
	goto_highlight: C('Highlights in this document'),
	goto_highlight_g: C('Highlights in every document'),
	goto_next_highlight: C('Next highlight'),
	goto_prev_highlight: C('Previous highlight'),
	goto_next_highlight_of_type: C('Next highlight of a type', { symbol: true }),
	goto_prev_highlight_of_type: C('Previous highlight of a type', { symbol: true }),
	toggle_select_highlight: C('Toggle select-to-highlight'),
	toggle_highlight: C('Toggle outlining links'),
	portal: C('Start a portal here; press again at the destination to make it'),
	goto_portal: C('Go to the portal’s destination'),
	delete_portal: C('Delete a portal'),
	edit_portal: C('Go to the nearest portal’s destination; prev_state then moves it to where you are'),
	overview_to_portal: C('Preview the portal'),
	goto_definition: C('Jump to the reference under the mouse (or at the selection)'),
	overview_definition: C('Preview the reference under the mouse (or at the selection)'),
	portal_to_definition: C('Portal to the reference'),
	smart_jump_under_cursor: C('Smart jump under the cursor'),
	overview_under_cursor: C('Preview under the cursor'),
	next_preview: C('Overview: next candidate'),
	previous_preview: C('Overview: previous candidate'),
	goto_overview: C('Jump to the place the overview shows'),
	portal_to_overview: C('Make a portal to the place the overview shows'),
	keyboard_select: C('Select text with hints'),
	keyboard_smart_jump: C('Smart jump with hints'),
	keyboard_overview: C('Preview with hints'),
	open_link: C('Open a link with hints'),
	toggle_window_configuration: C('Pop the helper (portal destinations) out into its own window, or back in'),
	toggle_one_window: C('Show or hide the helper pane (portal destinations)'),
	export: C('Export a backup of the library (with or without the PDFs)'),
	import: C('Import a backup (merges with what is here)'),
	embed_annotations: C('Download a copy of the PDF with highlights and bookmarks embedded'),
	open_selected_url: C('Open the selected URL in a new tab'),
	external_search: C('Search the web for the selection (search_url_ + letter in prefs)', { symbol: true }),
	execute: C('Run a macro (macros.js)'),
	execute_predefined_command: C('Run the macro set in execute_command_ + letter (prefs)', { symbol: true }),
	macros_user: C('Edit macros (macros.js)'),

	// Desktop-only Sioyek features with no browser equivalent
	new_window: C('New window', { later: 'dropped' }),
	close_window: C('Close window', { later: 'dropped' }),
	goto_window: C('Switch window', { later: 'dropped' }),
	open_document_embedded: C('Embedded file browser', { later: 'dropped' }),
	open_document_embedded_from_current_path: C('Embedded file browser', { later: 'dropped' }),
	toggle_synctex: C('SyncTeX', { later: 'dropped' }),
	synctex_under_cursor: C('SyncTeX', { later: 'dropped' }),
	toggle_mouse_drag_mode: C('Mouse drag mode', { later: 'dropped' }),
	toggle_visual_scroll: C('Visual scroll', { later: 'dropped' }),
	enter_visual_mark_mode: C('Ruler', { later: 'dropped' }),
	visual_mark_under_cursor: C('Ruler', { later: 'dropped' }),
	close_visual_mark: C('Ruler', { later: 'dropped' }),
	focus_text: C('Ruler', { later: 'dropped' }),
};

/** Without the list of macros (it loads in the background), any well-formed macro_ name is accepted. */
export function isKnownCommand(name: string, macros?: Set<string>): boolean {
	if (name in COMMANDS) return true;
	return macros ? macros.has(name) : /^macro_[a-z][a-z0-9_]*$/.test(name);
}

export function laterLabel(def: CommandDef): string | null {
	if (def.later === undefined) return null;
	return def.later === 'dropped' ? 'not available in the browser' : `planned for phase ${def.later}`;
}
