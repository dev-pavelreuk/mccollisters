/**
 * Blog post printing in Safari: a top margin on every page.
 *
 * Safari ignores the @page margins in assets/css/post-print.css, and it does
 * not repeat padding across pages (box-decoration-break), so pages 2+ printed
 * from the very top edge of the paper. Chrome, Edge and Firefox honour the CSS
 * and skip all of this.
 *
 * Just before Safari prints (beforeprint), this switches the inline print
 * stylesheet on for a moment, measures the article as it will print, and
 * starts each new page itself: a forced page break with a 0.5in spacer
 * (.mcc-pbreak). A paragraph that would run off the bottom of a page is split
 * between two lines; a list between two items; a heading moves to the next
 * page with the text under it. Everything is put back after printing.
 *
 * Safari prints about 16/15 of the CSS size and keeps roughly 10in of a US
 * Letter page for content (its header and footer take the rest), so each page
 * is filled to PAGE_HEIGHT = 9in of CSS (about 9.6in on paper). The slack
 * keeps measuring errors from pushing a line onto an extra page.
 *
 * Printed inline by inc/enqueue.php (mcc_post_print_script). Add ?mcc-paged=1
 * to a post's URL to run it in another browser for testing.
 */
(function () {
	"use strict";

	var ua = navigator.userAgent;
	var isSafari =
		/Safari\//.test(ua) &&
		!/Chrome|Chromium|CriOS|FxiOS|EdgiOS|Edg\/|OPR\/|Android/.test(ua);

	if (!isSafari && !/[?&]mcc-paged=1/.test(location.search)) {
		return;
	}

	var INCH = 96;
	var PAGE_HEIGHT = 9 * INCH; // content per printed page, spacer included
	var KEEP_WITH_HEADING = 0.6 * INCH; // text kept on the page under a heading
	var MIN_LINES = 2; // orphans / widows when a paragraph is split
	var SHORT_ENDING = 0.6 * INCH; // a last page shorter than this takes the previous paragraph too
	var END_ALLOWANCE = 0.35 * INCH; // extra room so the article's last lines don't get a page of their own

	var changes = [];
	var pageTop = 0;
	var pageEnd = 0;
	var lastText = null; // the article's last words: where its printed text ends

	function docTop(el) {
		return el.getBoundingClientRect().top + window.scrollY;
	}

	function docBottom(el) {
		return el.getBoundingClientRect().bottom + window.scrollY;
	}

	// Bottom of a text node's last line (trailing empty paragraphs don't count).
	function textBottom(node) {
		var range = document.createRange();
		range.selectNodeContents(node);
		var rects = range.getClientRects();

		return rects.length ? rects[rects.length - 1].bottom + window.scrollY : Infinity;
	}

	function findLastText(root) {
		if (!root) {
			return null;
		}

		var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
		var last = null;
		var node;

		while ((node = walker.nextNode())) {
			if (node.data.trim() && node.parentElement && isShown(node.parentElement)) {
				last = node;
			}
		}

		return last;
	}

	function isShown(el) {
		return el.getClientRects().length > 0;
	}

	function startPageBefore(el) {
		var spacer = document.createElement("div");
		spacer.className = "mcc-pbreak";
		spacer.setAttribute("aria-hidden", "true");
		el.parentNode.insertBefore(spacer, el);
		changes.push({ type: "spacer", el: spacer });

		pageTop = docTop(spacer);
		pageEnd = pageTop + PAGE_HEIGHT;
	}

	// Split a paragraph after the last line that fits on the page. Returns the
	// new element holding the rest, or null when it can't split sensibly.
	function splitParagraph(p) {
		var walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
		var range = document.createRange();
		var lineTop = -Infinity;
		var lines = 0;
		var linesBefore = 0;
		var splitNode = null;
		var splitOffset = 0;
		var node;

		while ((node = walker.nextNode())) {
			var word = /\S+/g;
			var match;

			while ((match = word.exec(node.data))) {
				range.setStart(node, match.index);
				range.setEnd(node, match.index + 1);

				var rects = range.getClientRects();
				if (!rects.length) {
					continue;
				}

				var top = rects[0].top + window.scrollY;
				if (top > lineTop + 2) {
					// First word of a new line.
					lines++;
					lineTop = top;

					if (!splitNode && rects[0].bottom + window.scrollY + 2 > pageEnd) {
						splitNode = node;
						splitOffset = match.index;
						linesBefore = lines - 1;
					}
				}
			}
		}

		if (!splitNode || linesBefore < MIN_LINES || lines - linesBefore < MIN_LINES) {
			return null;
		}

		var html = p.innerHTML;
		range.setStart(splitNode, splitOffset);
		range.setEnd(p, p.childNodes.length);

		var rest = p.cloneNode(false);
		rest.removeAttribute("id");
		rest.appendChild(range.extractContents());
		p.parentNode.insertBefore(rest, p.nextSibling);
		changes.push({ type: "split", el: p, rest: rest, html: html });

		return rest;
	}

	// Split a list before the first item that runs off the page.
	function splitList(list) {
		var items = Array.prototype.filter.call(list.children, function (li) {
			return li.tagName === "LI" && isShown(li);
		});

		for (var i = 1; i < items.length; i++) {
			if (docBottom(items[i]) > pageEnd) {
				var rest = list.cloneNode(false);
				rest.removeAttribute("id");

				if (list.tagName === "OL") {
					rest.start = (list.start || 1) + i;
				}

				var moved = items.slice(i);
				moved.forEach(function (li) {
					rest.appendChild(li);
				});
				list.parentNode.insertBefore(rest, list.nextSibling);
				changes.push({ type: "list", el: list, rest: rest, items: moved });

				return rest;
			}
		}

		return null;
	}

	// When only a line or two would go to the last page, take the paragraph
	// before (and a heading above it) along, so the last page isn't a stub.
	function shortEnding(el) {
		if (!lastText || textBottom(lastText) - docTop(el) > SHORT_ENDING) {
			return el;
		}

		var prev = el.previousElementSibling;
		while (prev && (!isShown(prev) || prev.classList.contains("mcc-pbreak"))) {
			prev = prev.previousElementSibling;
		}

		if (!prev || docTop(prev) <= pageTop + 2) {
			return el;
		}

		var above = prev.previousElementSibling;
		if (above && /^H[1-6]$/.test(above.tagName) && docTop(above) > pageTop + 2) {
			return above;
		}

		return prev;
	}

	var CONTAINERS = /^(DIV|SECTION|ARTICLE|HEADER|MAIN|ASIDE)$/;

	function place(el) {
		if (el.classList.contains("mcc-pbreak") || !isShown(el)) {
			return;
		}

		var top = docTop(el);
		var bottom = docBottom(el);
		var atPageTop = top <= pageTop + 2;

		if (/^H[1-6]$/.test(el.tagName)) {
			if (!atPageTop && bottom + KEEP_WITH_HEADING > pageEnd) {
				startPageBefore(el);
			}
			return;
		}

		if (bottom <= pageEnd) {
			return;
		}

		// The rest of the article fits in the page's spare room: keep it here.
		if (lastText && textBottom(lastText) <= pageEnd + END_ALLOWANCE) {
			pageEnd += END_ALLOWANCE;
			return;
		}

		// Runs off the page: look inside, split, or move it to the next page.
		if (CONTAINERS.test(el.tagName) && el.firstElementChild && top < pageEnd) {
			pageThrough(el);
			return;
		}

		var rest = null;
		if (top < pageEnd) {
			if (el.tagName === "P") {
				rest = splitParagraph(el);
			} else if (el.tagName === "UL" || el.tagName === "OL") {
				rest = splitList(el);
			}
		}

		if (rest) {
			startPageBefore(rest);
			return; // the rest is placed next, as the following sibling
		}

		if (!atPageTop) {
			startPageBefore(shortEnding(el));
		}

		// Taller than a page (rare: images are capped at 4in in print): let it
		// break where Safari puts it and carry on from its end.
		if (docBottom(el) > pageEnd) {
			pageTop = docBottom(el) - PAGE_HEIGHT / 2;
			pageEnd = pageTop + PAGE_HEIGHT;
		}
	}

	function pageThrough(container) {
		var el = container.firstElementChild;

		while (el) {
			place(el);
			el = el.nextElementSibling;
		}
	}

	function restore() {
		while (changes.length) {
			var change = changes.pop();

			if (change.type === "split") {
				change.rest.remove();
				change.el.innerHTML = change.html;
			} else if (change.type === "list") {
				change.items.forEach(function (li) {
					change.el.appendChild(li);
				});
				change.rest.remove();
			} else {
				change.el.remove();
			}
		}

		document.documentElement.classList.remove("mcc-paged");
	}

	function paginate() {
		var styles = document.getElementById("mcc-post-print");
		var main = document.querySelector("body.single .site-main");

		if (!styles || !main) {
			return;
		}

		document.documentElement.classList.add("mcc-paged");

		var media = styles.media;
		styles.media = "all";

		try {
			// Page 1 starts at the top of <body> (the logo).
			lastText = findLastText(main.querySelector(".single-post__content"));

			pageTop = docTop(document.body);
			pageEnd = pageTop + PAGE_HEIGHT;
			pageThrough(main);
		} finally {
			styles.media = media;
		}
	}

	window.addEventListener("beforeprint", function () {
		restore();

		try {
			paginate();
		} catch (error) {
			// Fall back to Safari's own page breaks rather than a broken printout.
			restore();
		}
	});

	window.addEventListener("afterprint", restore);
})();
