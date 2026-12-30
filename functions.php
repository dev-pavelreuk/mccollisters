<?php
/**
 * McCollister's Custom Theme functions.
 *
 * @package McCollisters
 */

if (!defined('ABSPATH')) {
	exit;
}

define('MCC_THEME_VERSION', '1.0.1');
define('MCC_THEME_DIR', get_stylesheet_directory());
define('MCC_THEME_URI', get_stylesheet_directory_uri());

$includes = [
	'/inc/theme-setup.php',
	'/inc/enqueue.php',
	'/inc/widgets.php',
	'/inc/post-types.php',
	'/inc/customizer.php',
	'/inc/template-functions.php',
	'/inc/mega-menu.php',
	'/inc/faq-cpt.php',
	'/inc/faq-data.php',
];

foreach ($includes as $file) {
	$path = MCC_THEME_DIR . $file;

	if (!file_exists($path)) {
		wp_die(
			'Required theme file is missing: ' . esc_html($path)
		);
	}

	require_once $path;
}

if (!function_exists('mcc_get_theme_option')) {
	wp_die(
		'The template-functions.php file was loaded, but mcc_get_theme_option() was not defined.'
	);
}

/**
 * Gravity Forms conversion tracker.
 *
 * Pushes the GA4 form-submission events that the Google Ads conversion actions
 * are built on, when a Gravity Forms AJAX confirmation is rendered. Requires
 * the GTM container to be loaded separately (Site Kit / head-footer-code).
 * Each form is tracked once per page load.
 *
 * Event names match the existing Ads conversion actions exactly so they can be
 * re-imported rather than rebuilt:
 *   form 2 (Contact Us)        -> contactus_form_submission
 *   form 3 (Talk to an Expert) -> general_form_submission
 *   any other form             -> general_form_submission
 *
 * Forms 2 and 3 also send generate_lead, the GA4 key event the auto transport
 * quote embed uses, with lead_source "website_form" and form_name. Its
 * form_page is the page the lead came from, as for the quote embed: here the
 * first page of the visit, e.g. /fitness/ for a visitor who arrived on a social
 * landing page and went on to Talk to an Expert. One GA4 report of
 * generate_lead by form_page then covers auto transport and those pages.
 *
 * Set window.mccTrackingDebug = true in the console to log pushes while
 * testing (see assets/js/tracking.js, which owns the click-based events).
 */
add_action('wp_footer', function () {
	?>
	<script>
	(function () {

		window.dataLayer = window.dataLayer || [];
		window.gfTrackedForms = window.gfTrackedForms || {};

		// Form ID -> [GA4 event name, human-readable form name, lead form name].
		// Forms with a lead form name also send a GA4 generate_lead (a key
		// event), like the auto transport quote embed in assets/js/tracking.js.
		var FORMS = {
			'2': ['contactus_form_submission', 'Contact Us', 'contact_us'],
			'3': ['general_form_submission', 'Talk to an Expert', 'talk_to_an_expert']
		};

		// The first page of this visit (remembered by the wp_head script below),
		// e.g. /fitness/ for someone who came in from a social post and then
		// went on to the Talk to an Expert form.
		function landingPage() {
			try {
				return window.sessionStorage.getItem('mccLandingPage') || window.location.pathname;
			} catch (error) {
				return window.location.pathname;
			}
		}

		function fire(formId) {

			formId = String(formId);

			// Prevent the same form submission from being tracked more than once.
			if (window.gfTrackedForms[formId]) {
				return;
			}

			window.gfTrackedForms[formId] = true;

			var config = FORMS[formId] || ['general_form_submission', 'Gravity Form ' + formId];

			send(config[0], {
				form_id: formId,
				form_name: config[1]
			});

			if (config[2]) {
				send('generate_lead', {
					lead_source: 'website_form',
					form_name: config[2],
					form_page: landingPage()
				});
			}
		}

		function send(name, params) {

			// Route through the shared sender in assets/js/tracking.js, which
			// picks the right transport (GTM object push vs gtag command).
			if (typeof window.mccTrack === 'function') {
				window.mccTrack(name, params);
				return;
			}

			// Fallback if tracking.js has not executed yet (NitroPack defers
			// scripts). Same rule: gtag.js ignores plain {event: ...} objects.
			var containers = window.google_tag_manager;
			var hasGtm = false;

			try {
				hasGtm = !!containers && Object.keys(containers).some(function (key) {
					return key.indexOf('GTM-') === 0;
				});
			} catch (error) {
				hasGtm = false;
			}

			if (hasGtm) {
				var data = { event: name };
				Object.keys(params).forEach(function (key) {
					data[key] = params[key];
				});
				window.dataLayer.push(data);
			} else if (typeof window.gtag === 'function') {
				window.gtag('event', name, params);
			} else {
				window.dataLayer.push(arguments_of('event', name, params));
			}

			if (window.mccTrackingDebug) {
				console.log('[mcc-tracking]', hasGtm ? 'gtm' : 'gtag', name, params);
			}
		}

		// Builds a real `arguments` object, which is what gtag.js expects to
		// find on the dataLayer command queue (a plain array is not equivalent).
		function arguments_of() {
			return arguments;
		}

		function check() {

			var confirmations = document.querySelectorAll(
				'[id^="gform_confirmation_wrapper_"]'
			);

			Array.prototype.forEach.call(confirmations, function (confirmation) {

				var formId = confirmation.id.replace(
					'gform_confirmation_wrapper_',
					''
				);

				fire(formId);
			});
		}

		// Wait for the visitor's cookie consent before sending anything.
		//
		// The confirmation page is the response to the form's POST, so it is
		// never served from NitroPack's cache, and on it gtag.js loads before
		// Complianz restores the visitor's earlier consent. Events sent in that
		// gap go out as consent-denied pings (gcs=G100), which GA4 leaves out
		// of reports and Realtime, so the form events were not being recorded.
		// Complianz dispatches cmplz_fire_categories once it has applied the
		// consent; start checking shortly after that, or after the page has
		// loaded, or after 4 seconds at the latest.
		var started = false;

		function start() {
			if (started) {
				return;
			}

			started = true;

			check();

			// Keep checking, for AJAX confirmation messages.
			setInterval(check, 500);
		}

		document.addEventListener('cmplz_fire_categories', function () {
			setTimeout(start, 300);
		});

		window.addEventListener('load', function () {
			setTimeout(start, 1500);
		});

		if (document.readyState === 'complete') {
			setTimeout(start, 1500);
		}

		setTimeout(start, 4000);

	})();
	</script>
	<?php
}, 999);

/**
 * Remember the first page of each visit, for the form leads above.
 *
 * Stored in sessionStorage (this browser tab only, cleared when it closes),
 * so a lead from the Talk to an Expert or Contact Us form can be credited to
 * the page the visitor arrived on, such as a social landing page (/fitness/,
 * /aerospace/, ...). Inline and nitro-exclude so it runs on arrival: NitroPack
 * delays theme scripts, and a visitor who clicks straight through to the form
 * would otherwise leave before the landing page was recorded.
 */
add_action('wp_head', function () {
	echo "<script nitro-exclude>try{sessionStorage.getItem('mccLandingPage')||sessionStorage.setItem('mccLandingPage',location.pathname)}catch(e){}</script>\n";
}, 1);

/**
 * EqualWeb (interdeal) accessibility widget.
 *
 * Loads the EqualWeb accessibility toolbar for ADA/WCAG support (sitekey
 * 41c9e1623efcda52a548e1ce628ee860, EqualWeb core 5.3.1). This is the current
 * snippet from the EqualWeb dashboard — the core version and its SRI integrity
 * hash MUST stay in sync or the browser blocks the script and the widget won't
 * render. Update both together if EqualWeb issues a new version.
 */
add_action('wp_footer', function () {
	?>
	<!-- Accessibility Code for "mccollisters.com" -->
	<script>
	/*
	Want to customize your button? visit our documentation page:
	https://login.equalweb.com/custom-button
	*/
	window.interdeal = {
		get sitekey (){ return "41c9e1623efcda52a548e1ce628ee860"} ,
		get domains(){
			return {
				"js": "https://cdn.equalweb.com/",
				"acc": "https://access.equalweb.com/"
			}
		},
		"Position": "right",
		"Menulang": "EN",
		"draggable": true,
		"btnStyle": {
			"vPosition": [
				"50%",
				"50%"
			],
			"margin": [
				"0",
				"0"
			],
			"scale": [
				"0.5",
				"0.5"
			],
			"color": {
				"main": "#1c4bb6",
				"second": "#ffffff"
			},
			"icon": {
				"outline": false,
				"outlineColor": "#ffffff",
				"type":  1 ,
				"shape": "circle"
			}
		},
	};

	(function(doc, head, body){
		var coreCall             = doc.createElement('script');
		coreCall.src             = interdeal.domains.js + 'core/5.3.1/accessibility.js';
		coreCall.defer           = true;
		coreCall.integrity       = 'sha512-3qLj5jbjMQnXk+FqEdVJjUnjJBGuBTRVOwaiT0ms6mQKQcrz4nulBxl2Hsr0/PpvEqdyJsMsU1NB+Mtfzw8hxA==';
		coreCall.crossOrigin     = 'anonymous';
		coreCall.setAttribute('data-cfasync', true );
		body? body.appendChild(coreCall) : head.appendChild(coreCall);
	})(document, document.head, document.body);
	</script>
	<?php
}, 100);
