// Métricas de uso anônimas do próprio painel (GoatCounter, sem cookies).
// Painel: https://goatcounter-hub.goatcounter.com
// Sem script externo: a CSP só aceita código deste site, e o painel guarda a chave da API.
// Envia uma visita direto ao endpoint /count (mesma API do count.js oficial).
// Não conta em localhost/file:, em navegador automatizado nem com localStorage.skipgc === 't'.
(function () {
  'use strict';
  var ENDPOINT = 'https://goatcounter-hub.goatcounter.com/count';
  try { if (localStorage.getItem('skipgc') === 't') return; } catch (e) { /* sem storage */ }
  var h = location.hostname;
  if (location.protocol === 'file:' || h === 'localhost' || h === '[::1]' || /^127\.|^0\.0\.0\.0$|^192\.168\./.test(h)) return;
  if (navigator.webdriver === true) return;

  var q = new URLSearchParams({
    p: location.pathname,
    t: document.title,
    s: screen.width + ',' + screen.height + ',' + (window.devicePixelRatio || 1),
    rnd: Math.random().toString(36).slice(2, 8),
  });
  if (document.referrer && document.referrer.indexOf(location.origin) !== 0) q.set('r', document.referrer);
  fetch(ENDPOINT + '?' + q, { mode: 'no-cors', keepalive: true, credentials: 'omit' }).catch(function () {});
})();
