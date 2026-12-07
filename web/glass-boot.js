// Liquid glass, before first paint: applies the remembered Full / Lite / Off (localStorage 'sonara.glass', a JSON
// string written by web/app.js) as <html data-glass>, so Lite and Off never flash the full blur and moving light.
// A classic script in <head> (not a module, not inline: the /link page allows only its own script files).
// web/ui/glass.js takes over once the app loads.
(function () {
  var mode = 'full';
  try {
    var v = JSON.parse(localStorage.getItem('sonara.glass') || 'null');
    if (v === 'lite' || v === 'off') mode = v;
    // No choice saved: a computer SONARA last rated 'low' (web/ui/performance.js) starts in Lite.
    else if (v === null && JSON.parse(localStorage.getItem('sonara.perfTier') || 'null') === 'low') mode = 'lite';
  } catch (e) { /* storage disabled or a stray value: Full */ }
  document.documentElement.setAttribute('data-glass', mode);
}());
