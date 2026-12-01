window.dataLayer = window.dataLayer || [];
function gtag() { window.dataLayer.push(arguments); }
gtag('js', new Date());
// Keep local development and previews out of production GA4 metrics.
if (['localhost', '127.0.0.1', '::1', '[::1]'].includes(window.location.hostname)) window['ga-disable-G-4DVBKX599T'] = true;
gtag('config', 'G-4DVBKX599T');
