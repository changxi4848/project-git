/* 压测：?bench=3000 打开时运行，结果写入页面标题与页脚，便于无头截图读取 */
(function () {
  function run(n) {
    if (!window.__PG_BENCH__) return setTimeout(function () { run(n); }, 300);
    var out = [];
    ['.'].forEach(function () {});
    var r = window.__PG_BENCH__(n, { runs: 12 });
    out.push(r);

    // 关掉视口裁剪再跑一次做对比
    if (window.PGLayout && PGLayout.visible) {
      var saved = PGLayout.visible;
      PGLayout.visible = function () { return true; };
      var r2 = window.__PG_BENCH__(n, { runs: 12 });
      PGLayout.visible = saved;
      out.push(r2);
    }

    var lines = out.map(function (x, i) {
      return (i === 0 ? '开启裁剪' : '关闭裁剪') + '：' + x.nodes + ' 条，画出 ' + x.drawnCards +
        ' 张，布局 ' + x.layoutMs + ' ms，单帧中位 ' + x.drawMedianMs + ' ms，最差 ' + x.drawMaxMs + ' ms';
    });
    var box = document.getElementById('pg-diag') || (function () {
      var d = document.createElement('div');
      d.id = 'pg-diag';
      d.style.cssText = 'position:fixed;left:8px;bottom:8px;z-index:9999;font:12px monospace;background:#fff;padding:6px;border:1px solid #ccc;max-width:95vw';
      document.body.appendChild(d);
      return d;
    })();
    box.textContent = lines.join(' | ');
    document.title = 'BENCH ' + lines.join(' | ');
    report({ bench: out });
  }
  function report(obj) {
    try { fetch('/api/clientlog', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(obj) }); } catch (e) {}
  }
  var n = Number(new URLSearchParams(location.search).get('bench')) || 0;
  if (n) setTimeout(function () {
    try { run(n); } catch (e) { report({ benchError: String(e && e.message || e), stack: String(e && e.stack || '').slice(0, 400) }); }
  }, 1200);
})();
