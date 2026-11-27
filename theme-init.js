// Aplica o tema salvo antes do primeiro desenho da página (evita piscar o tema errado).
// Sem tema salvo, segue o sistema: claro → "claro", escuro → "meia-noite".
(function () {
  var THEMES = ['meia-noite', 'grafite', 'claro', 'papel'];
  var saved = null;
  try { saved = localStorage.getItem('gch_theme'); } catch (e) { /* sem storage */ }
  var theme = THEMES.indexOf(saved) >= 0
    ? saved
    : (window.matchMedia && matchMedia('(prefers-color-scheme: light)').matches ? 'claro' : 'meia-noite');
  document.documentElement.setAttribute('data-theme', theme);
})();
