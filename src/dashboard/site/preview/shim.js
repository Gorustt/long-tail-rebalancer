// TEMPORARY preview only (removed before merge): Guardian Scout reads the display file built from this branch's code.
(function () {
  var S = window.GuardianScout, r = S.render;
  S.render = function (get, el, opts) {
    return r(function (n) { return n === 'agent-pages' ? fetch('preview/agent-pages.json', { cache: 'no-cache' }).then(function (x) { return x.json(); }) : get(n); }, el, opts);
  };
})();
