// T-269 验证：长文本粘贴 -> 粘贴块；并且「先打字再粘贴」不能吃掉刚打的字
(async function () {
  var out = [];
  function log(k, v) { out.push({ k: k, v: v }); }

  var root = document.querySelector('.composer-editor-content');
  if (!root) return JSON.stringify({ error: 'no editor' });

  function clear() {
    root.focus();
    var sel = window.getSelection();
    var r = document.createRange();
    r.selectNodeContents(root);
    sel.removeAllRanges();
    sel.addRange(r);
    document.execCommand('delete', false);
  }

  function makeLong() {
    var t = '';
    for (var i = 0; i < 100; i++) t += 'LINE-' + i + ' 长文本填充填充填充填充填充填充填充填充填充。\n';
    return t;
  }

  function paste(text) {
    var dt = new DataTransfer();
    dt.setData('text/plain', text);
    var ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
    root.dispatchEvent(ev);
  }

  function caretToEnd() {
    root.focus();
    var s = window.getSelection();
    var r = document.createRange();
    r.selectNodeContents(root);
    r.collapse(false);
    s.removeAllRanges();
    s.addRange(r);
  }

  // ---- 场景 1：空编辑器粘贴长文本 ----
  clear();
  await new Promise(function (r) { setTimeout(r, 200); });
  caretToEnd();
  paste(makeLong());
  await new Promise(function (r) { setTimeout(r, 500); });
  log('1_emptyPaste', {
    chipCount: root.querySelectorAll('[data-pasted-ref="true"]').length,
    domLen: (root.innerText || '').length,
    label: (root.querySelector('[data-pasted-ref="true"]') || {}).innerText || null
  });

  // ---- 场景 2：先打字，立刻粘贴（不等 rAF）----
  clear();
  await new Promise(function (r) { setTimeout(r, 200); });
  caretToEnd();
  document.execCommand('insertText', false, 'AAA ');
  paste(makeLong()); // 同一宏任务，rAF 未跑
  await new Promise(function (r) { setTimeout(r, 500); });
  log('2_typeThenPasteImmediate', {
    chipCount: root.querySelectorAll('[data-pasted-ref="true"]').length,
    domText: (root.innerText || '').slice(0, 60),
    textBeforeChip: (root.innerText || '').split('粘贴')[0]
  });

  // ---- 场景 3：先打字，等一拍再粘贴 ----
  clear();
  await new Promise(function (r) { setTimeout(r, 200); });
  caretToEnd();
  document.execCommand('insertText', false, 'BBB ');
  await new Promise(function (r) { setTimeout(r, 300); });
  paste(makeLong());
  await new Promise(function (r) { setTimeout(r, 500); });
  log('3_typeThenPasteDelayed', {
    chipCount: root.querySelectorAll('[data-pasted-ref="true"]').length,
    domText: (root.innerText || '').slice(0, 60)
  });

  // ---- 场景 4：连粘两次 ----
  clear();
  await new Promise(function (r) { setTimeout(r, 200); });
  caretToEnd();
  paste(makeLong());
  await new Promise(function (r) { setTimeout(r, 400); });
  caretToEnd();
  paste(makeLong());
  await new Promise(function (r) { setTimeout(r, 400); });
  log('4_pasteTwice', {
    chipCount: root.querySelectorAll('[data-pasted-ref="true"]').length,
    domText: (root.innerText || '').slice(0, 80)
  });

  // ---- 场景 5：短文本（应内联，不出块）----
  clear();
  await new Promise(function (r) { setTimeout(r, 200); });
  caretToEnd();
  paste('短文本 hello');
  await new Promise(function (r) { setTimeout(r, 400); });
  log('5_shortPaste', {
    chipCount: root.querySelectorAll('[data-pasted-ref="true"]').length,
    domText: (root.innerText || '').slice(0, 60)
  });

  clear();
  await new Promise(function (r) { setTimeout(r, 200); });
  return JSON.stringify(out, null, 2);
})()
