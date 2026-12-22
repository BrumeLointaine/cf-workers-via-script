// ==UserScript==
// @name         Cloudflare Workers 手机代码助手（Via 全选/替换）
// @namespace    https://github.com/BrumeLointaine
// @version      2.3.2
// @description  手机上全选、复制、替换、清空 Cloudflare Workers 编辑器代码，支持 Via 浏览器，可拖动悬浮按钮
// @author       BrumeLointaine
// @license      MIT
// @match        https://dash.cloudflare.com/*
// @match        https://*.devprod.cloudflare.dev/*
// @match        https://quick-edit-cny.pages.dev/*
// @match        https://*.quick-edit-cny.pages.dev/*
// @grant        unsafeWindow
// @grant        GM_setClipboard
// @homepageURL  https://github.com/BrumeLointaine/cloudflare-workers-via-script
// @supportURL   https://github.com/BrumeLointaine/cloudflare-workers-via-script/issues
// @downloadURL  https://raw.githubusercontent.com/BrumeLointaine/cloudflare-workers-via-script/main/cloudflare-workers-via-script.user.js
// @updateURL    https://raw.githubusercontent.com/BrumeLointaine/cloudflare-workers-via-script/main/cloudflare-workers-via-script.user.js
// @run-at       document-start
// ==/UserScript==

(function () {
  'use strict';

  var pageWindow = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
  var lastFocusedRoot = null;
  var toolbar = null;
  var toolbarButtons = {};

  var captured = {
    port: null,
    send: null,
    name: '',
    entrypoint: '',
    files: null,
    ready: false,
    inject: null,
    lastEcho: null
  };
  var OrigMC = null;
  var bridges = (typeof WeakMap !== 'undefined') ? new WeakMap() : null;

  function copyBytes(b) {

    if (ArrayBuffer.isView(b)) return new Uint8Array(b);
    if (b && typeof b === 'object' && typeof b.byteLength === 'number') {
      return new Uint8Array(new Uint8Array(b));
    }
    if (typeof b === 'string') return new TextEncoder().encode(b);
    return new Uint8Array(0);
  }

  function copyFiles(files) {
    return (files || []).map(function (f) {
      return { path: f.path, contents: copyBytes(f.contents) };
    });
  }

  function decodeBytes(b) {
    try { return new TextDecoder().decode(copyBytes(b)); } catch (e) { return ''; }
  }

  function entryFile(files) {
    if (!files || !files.length) return null;
    for (var i = 0; i < files.length; i++) {
      if (files[i].path === captured.entrypoint) return files[i];
    }
    for (var j = 0; j < files.length; j++) {
      if (files[j].path.endsWith('/' + captured.entrypoint)) return files[j];
    }
    return files[0];
  }

  function captureOutgoing(port, origSend, msg) {
    if (!msg || msg.type !== 'WorkerLoaded' || !msg.body) return;
    captured.port = port;
    captured.send = origSend;
    var bridge = bridges ? bridges.get(port) : null;
    captured.inject = bridge ? bridge.inject : null;
    captured.name = msg.body.name || '';
    captured.entrypoint = msg.body.entrypoint || '';
    captured.files = copyFiles(msg.body.files);
    captured.ready = true;
  }

  function captureIncoming(port, msg) {
    if (!msg || !captured.ready || port !== captured.port || !msg.body) return;
    var body = msg.body;
    if (msg.type === 'UpdateFile' || msg.type === 'CreateFile') {
      var rel = String(body.path || '').replace(/^\//, '');
      if (captured.name && rel.indexOf(captured.name + '/') === 0) {
        rel = rel.slice(captured.name.length + 1);
      }
      var found = null;
      captured.files.forEach(function (f) {
        if (f.path === body.path || f.path === rel || f.path.endsWith('/' + rel)) found = f;
      });
      if (found) found.contents = copyBytes(body.contents);
      else captured.files.push({ path: rel, contents: copyBytes(body.contents) });
      captured.lastEcho = { path: rel, text: decodeBytes(body.contents), time: Date.now() };
    } else if (msg.type === 'DeleteFile') {
      captured.files = captured.files.filter(function (f) {
        return f.path !== body.path && !f.path.endsWith('/' + String(body.path || '').replace(/^\//, ''));
      });
    } else if (msg.type === 'SetEntryPoint' && body.path) {
      captured.entrypoint = String(body.path).replace(/^\//, '').split('/').pop();
    }
  }

  function hookChannel(mc) {
    try {
      var real1 = mc.port1;
      var real2 = mc.port2;
      if (!real1 || real1.__cfwHooked) return mc;
      real1.__cfwHooked = true;
      var origSend = real1.postMessage.bind(real1);
      real1.postMessage = function (msg, transfer) {
        try { captureOutgoing(real1, origSend, msg); } catch (e) {}
        return origSend(msg, transfer);
      };

      if (OrigMC && bridges && real2) {
        try {
          var bridgeChannel = new OrigMC();
          var ourSide = bridgeChannel.port1;
          var editorSide = bridgeChannel.port2;
          real2.addEventListener('message', function (e) {
            try { ourSide.postMessage(e.data); } catch (err) {}
          });
          ourSide.addEventListener('message', function (e) {
            try { captureIncoming(real1, e.data); } catch (err) {}
            try { real2.postMessage(e.data); } catch (err) {}
          });
          real2.start();
          ourSide.start();
          Object.defineProperty(mc, 'port2', {
            configurable: true,
            get: function () { return editorSide; }
          });
          bridges.set(real1, {
            inject: function (msg) { real2.postMessage(msg); }
          });
          return mc;
        } catch (e) {}
      }

      real1.addEventListener('message', function (e) {
        try { captureIncoming(real1, e.data); } catch (err) {}
      });
    } catch (e) {}
    return mc;
  }

  (function installChannelHook() {
    try {
      OrigMC = pageWindow.MessageChannel;
      if (!OrigMC || pageWindow.__cfwMcHooked) return;
      pageWindow.__cfwMcHooked = true;
      var Patched = function () { return hookChannel(new OrigMC()); };
      Patched.prototype = OrigMC.prototype;
      pageWindow.MessageChannel = Patched;
    } catch (e) {}
  })();

  function channelStatus() {
    if (!captured.ready) {
      return '未捕获通道：回 dash 首页刷新，再点进编辑页（不要直接刷新编辑页）';
    }
    var f = entryFile(captured.files);
    return '已捕获 ' + captured.name + ' / ' + captured.entrypoint +
      '（' + (f ? decodeBytes(f.contents).length : 0) + ' 字符，共 ' +
      captured.files.length + ' 个文件）';
  }

  function channelCopy() {
    if (!captured.ready) { note(channelStatus()); return; }
    var text = decodeBytes(entryFile(captured.files).contents);
    function done(ok) {
      note(ok ? '已复制全部代码（' + text.length + ' 字符）' : '复制失败');
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { done(true); }, function () { done(legacyCopyText(text)); });
    } else {
      done(legacyCopyText(text));
    }
  }

  function legacyCopyText(text) {
    try {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0;';
      document.body.appendChild(ta);
      ta.select();
      ta.setSelectionRange(0, text.length);
      var ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch (e) { return false; }
  }

  function channelSendFiles(files, label, expectText) {
    captured.lastEcho = null;
    captured.send({
      type: 'WorkerLoaded',
      body: { name: captured.name, entrypoint: captured.entrypoint, files: copyFiles(files) }
    });
    if (captured.inject) {

      setTimeout(function () {
        try {
          captured.inject({
            type: 'UpdateFile',
            body: {
              path: '/' + captured.entrypoint,
              contents: new TextEncoder().encode(expectText)
            }
          });
          var entry = entryFile(captured.files);
          if (entry) entry.contents = new TextEncoder().encode(expectText);
          note(label + '，已通知后台更新草稿，可部署');
        } catch (e) {
          note(label + '，通知后台失败，手动在编辑器里动一下再部署');
        }
      }, 500);
      return;
    }
    setTimeout(function () {
      var echo = captured.lastEcho;
      if (echo && echo.text === expectText) {
        note(label + '，编辑器已回传确认，核对后手动部署');
      } else {
        note(label + '，若部署按钮是灰的，手动在编辑器里动一下');
      }
    }, 3000);
  }

  function channelReplace(text) {
    if (!captured.ready) { note(channelStatus()); return; }
    var files = copyFiles(captured.files);
    entryFile(files).contents = new TextEncoder().encode(text);
    channelSendFiles(files, '已把新代码发给编辑器（' + text.length + ' 字符）', text);
  }

  function channelClear() {
    if (!captured.ready) { note(channelStatus()); return; }
    var files = copyFiles(captured.files);
    entryFile(files).contents = new Uint8Array(0);
    channelSendFiles(files, '已清空全部代码', '');
  }

  try {
  } catch (e) {}

  function visibleEditors() {
    var nodes = document.querySelectorAll('.monaco-editor');
    var list = [];
    for (var i = 0; i < nodes.length; i++) {
      var r = nodes[i].getBoundingClientRect();
      if (r.width > 80 && r.height > 80) list.push(nodes[i]);
    }
    return list;
  }

  function findEditorRoot() {
    var list = visibleEditors();
    if (!list.length) return null;
    if (lastFocusedRoot && list.indexOf(lastFocusedRoot) !== -1) return lastFocusedRoot;

    list.sort(function (a, b) {
      var ra = a.getBoundingClientRect();
      var rb = b.getBoundingClientRect();
      return rb.width * rb.height - ra.width * ra.height;
    });
    return list[0];
  }

  function inputTarget(root) {
    return (
      root.querySelector('.native-edit-context') ||
      root.querySelector('textarea.inputarea') ||
      root.querySelector('textarea') ||
      root.querySelector('[contenteditable="true"]') ||
      root
    );
  }

  function focusEditor(root) {
    var t = inputTarget(root);
    try { t.focus({ preventScroll: true }); } catch (e) { try { t.focus(); } catch (e2) {} }
    return t;
  }

  function monacoEditor(root) {
    try {
      var monaco = pageWindow.monaco;
      if (!monaco || !monaco.editor) return null;
      var editors = [];
      if (typeof monaco.editor.getEditors === 'function') editors = monaco.editor.getEditors();
      for (var i = 0; i < editors.length; i++) {
        var ed = editors[i];
        var dom = typeof ed.getDomNode === 'function' ? ed.getDomNode() : null;
        if (!dom || dom === root || root.contains(dom) || dom.contains(root)) return ed;
      }
      return editors[0] || null;
    } catch (e) {
      return null;
    }
  }

  function sendKey(root, key, code, keyCode, ctrl) {
    var t = focusEditor(root);
    ['keydown', 'keyup'].forEach(function (type) {
      var ev;
      try {
        ev = new KeyboardEvent(type, {
          key: key,
          code: code,
          ctrlKey: ctrl !== false,
          bubbles: true,
          cancelable: true,
          composed: true
        });
      } catch (e) {
        ev = document.createEvent('Event');
        ev.initEvent(type, true, true);
        ev.key = key; ev.code = code; ev.ctrlKey = true;
      }

      try {
        Object.defineProperty(ev, 'keyCode', { get: function () { return keyCode; } });
        Object.defineProperty(ev, 'which', { get: function () { return keyCode; } });
      } catch (e) {}
      t.dispatchEvent(ev);
    });
  }

  function selectAll(root) {
    var ed = monacoEditor(root);
    if (ed && typeof ed.getModel === 'function' && ed.getModel()) {
      try {
        ed.focus();
        ed.setSelection(ed.getModel().getFullModelRange());
        return 'api';
      } catch (e) {}
    }
    sendKey(root, 'a', 'KeyA', 65);
    return 'key';
  }

  function note(msg) {

  }

  function copyAll(root) {
    var ed = monacoEditor(root);
    if (ed && typeof ed.getValue === 'function') {
      var text = ed.getValue();
      if (typeof GM_setClipboard === 'function') {
        GM_setClipboard(text, 'text');
        note('已复制全部代码（' + text.length + ' 字符）');
        return;
      }
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(
          function () { note('已复制全部代码（' + text.length + ' 字符）'); },
          function () { fallbackCopy(root); }
        );
        return;
      }
    }
    fallbackCopy(root);
  }

  function fallbackCopy(root) {
    selectAll(root);
    var ok = false;
    try { ok = document.execCommand('copy'); } catch (e) {}
    note(ok ? '已全选并复制，去别处粘贴验证一下' : '已全选，复制可能没成功，长按选区试试复制');
  }

  function visibleText(root) {
    var lines = root.querySelectorAll('.view-lines .view-line');
    var out = '';
    for (var i = 0; i < lines.length; i++) out += lines[i].textContent + '\n';
    return out.replace(/\s+/g, '');
  }

  function replaceWith(root, text) {
    var ed = monacoEditor(root);
    if (ed && typeof ed.setValue === 'function') {
      try {
        ed.setValue(text);
        ed.focus();
        note('已替换全部代码（' + text.length + ' 字符），检查无误再部署');
        return;
      } catch (e) {}
    }

    selectAll(root);
    var t = focusEditor(root);

    var pasted = false;
    try {
      var dt = new DataTransfer();
      dt.setData('text/plain', text);
      var ev;
      try {
        ev = new ClipboardEvent('paste', { bubbles: true, cancelable: true, composed: true, clipboardData: dt });
      } catch (e) {
        ev = document.createEvent('Event');
        ev.initEvent('paste', true, true);
      }
      if (!ev.clipboardData) {
        try { Object.defineProperty(ev, 'clipboardData', { get: function () { return dt; } }); } catch (e) {}
      }
      t.dispatchEvent(ev);
      pasted = true;
    } catch (e) {}

    var lastLine = text.replace(/\s+$/, '').split('\n').pop().replace(/\s+/g, '');
    setTimeout(function () {
      var seen = lastLine && visibleText(root).indexOf(lastLine.slice(0, 60)) !== -1;
      if (!seen) {
        try {
          selectAll(root);
          focusEditor(root);
          document.execCommand('insertText', false, text);
        } catch (e) {}
      }
      note('已执行替换（' + text.length + ' 字符），部署前检查首尾行');
    }, pasted ? 150 : 0);
  }

  function copyText(text) {
    function done(ok) {
      note(ok ? '已复制（' + text.length + ' 字符）' : '复制失败，长按文本手动复制');
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(
        function () { done(true); },
        function () { done(legacyCopyText(text)); }
      );
    } else {
      done(legacyCopyText(text));
    }
  }

  function openCodeSheet(root, preset, titleText, autoSelect) {
    closeCodeSheet();
    var mask = document.createElement('div');
    mask.id = 'cfw-mask';
    mask.style.cssText =
      'position:fixed;inset:0;z-index:2147483646;background:rgba(0,0,0,.55);' +
      'display:flex;align-items:center;justify-content:center;padding:14px;box-sizing:border-box;' +
      'font-family:system-ui,-apple-system,sans-serif;';

    var box = document.createElement('div');
    box.style.cssText =
      'background:#fff;color:#111;border-radius:14px;padding:16px;width:100%;max-width:560px;box-sizing:border-box;' +
      'box-shadow:0 12px 40px rgba(0,0,0,.35);';

    var title = document.createElement('div');
    title.textContent = titleText;
    title.style.cssText = 'font-size:15px;font-weight:600;margin-bottom:4px;';

    var status = document.createElement('div');
    status.style.cssText = 'font-size:12px;color:#666;margin-bottom:10px;';

    var ta = document.createElement('textarea');
    ta.placeholder = '长按这里粘贴新代码';
    ta.value = preset || '';
    ta.spellcheck = false;

    ta.style.cssText =
      'width:100%;height:40vh;box-sizing:border-box;font-size:16px;line-height:1.45;' +
      'border:1px solid #bbb;border-radius:8px;padding:10px;' +
      'font-family:ui-monospace,Menlo,Consolas,monospace;';

    function refreshStatus() {
      status.textContent = '当前 ' + ta.value.length + ' 字符 · 确认替换后部署前请核对';
    }
    ta.addEventListener('input', refreshStatus);
    refreshStatus();

    function row() {
      var r = document.createElement('div');
      r.style.cssText = 'display:flex;gap:10px;margin-top:10px;';
      return r;
    }
    function btn(text, primary, handler) {
      var b = document.createElement('button');
      b.textContent = text;
      b.style.cssText = primary
        ? 'flex:2;padding:12px;font-size:15px;border:0;border-radius:8px;background:#f6821f;color:#fff;font-weight:600;'
        : 'flex:1;padding:12px;font-size:15px;border:1px solid #bbb;border-radius:8px;background:#f5f5f5;color:#111;';
      b.addEventListener('click', handler);
      return b;
    }

    var row1 = row();
    row1.appendChild(btn('全选', false, function () {
      ta.focus();
      ta.select();
      try { ta.setSelectionRange(0, ta.value.length); } catch (e) {}
      note('已全选（' + ta.value.length + ' 字符）');
    }));
    row1.appendChild(btn('复制', false, function () { copyText(ta.value); }));

    var row2 = row();
    row2.appendChild(btn('取消', false, closeCodeSheet));
    row2.appendChild(btn('确认替换', true, function () {
      var text = ta.value;
      if (!text.trim()) { note('框里还没有代码'); return; }
      closeCodeSheet();
      if (root) replaceWith(root, text);
      else channelReplace(text);
    }));

    box.appendChild(title);
    box.appendChild(status);
    box.appendChild(ta);
    box.appendChild(row1);
    box.appendChild(row2);
    mask.appendChild(box);
    mask.addEventListener('click', function (e) { if (e.target === mask) closeCodeSheet(); });
    document.body.appendChild(mask);

    setTimeout(function () {
      ta.focus();
      if (autoSelect) {
        ta.select();
        try { ta.setSelectionRange(0, ta.value.length); } catch (e) {}
      }
    }, 60);
  }

  function closeCodeSheet() {
    var m = document.getElementById('cfw-mask');
    if (m) m.remove();
  }

  function pasteReplace(root) {

    if (navigator.clipboard && navigator.clipboard.readText) {
      navigator.clipboard.readText().then(
        function (text) { openCodeSheet(root, text || '', '粘贴替换', false); },
        function () { openCodeSheet(root, '', '粘贴替换', false); }
      );
    } else {
      openCodeSheet(root, '', '粘贴替换', false);
    }
  }

  function clearEditor(root) {
    var ed = monacoEditor(root);
    if (ed && typeof ed.setValue === 'function') {
      try { ed.setValue(''); ed.focus(); note('已清空全部代码'); return; } catch (e) {}
    }
    selectAll(root);
    sendKey(root, 'Delete', 'Delete', 46, false);
    note('已清空全部代码');
  }

  function confirmClear(root) {
    if (!root && !captured.ready) { note(channelStatus()); return; }
    closeCodeSheet();
    var mask = document.createElement('div');
    mask.id = 'cfw-mask';
    mask.style.cssText =
      'position:fixed;inset:0;z-index:2147483646;background:rgba(0,0,0,.55);' +
      'display:flex;align-items:center;justify-content:center;padding:14px;box-sizing:border-box;' +
      'font-family:system-ui,-apple-system,sans-serif;';
    var box = document.createElement('div');
    box.style.cssText =
      'background:#fff;color:#111;border-radius:14px;padding:18px;width:100%;max-width:420px;box-sizing:border-box;' +
      'box-shadow:0 12px 40px rgba(0,0,0,.35);';
    var title = document.createElement('div');
    title.textContent = '清空全部代码？';
    title.style.cssText = 'font-size:16px;font-weight:600;margin-bottom:8px;';
    var desc = document.createElement('div');
    desc.textContent = '入口文件的代码会被全部清空。还没部署的话，刷新编辑页能回到已部署的版本。';
    desc.style.cssText = 'font-size:13px;line-height:1.6;color:#555;';
    var row = document.createElement('div');
    row.style.cssText = 'display:flex;gap:10px;margin-top:16px;';
    var cancel = document.createElement('button');
    cancel.textContent = '取消';
    cancel.style.cssText = 'flex:1;padding:12px;font-size:15px;border:1px solid #bbb;border-radius:8px;background:#f5f5f5;color:#111;';
    cancel.addEventListener('click', closeCodeSheet);
    var ok = document.createElement('button');
    ok.textContent = '确认清空';
    ok.style.cssText = 'flex:1;padding:12px;font-size:15px;border:0;border-radius:8px;background:#d92d20;color:#fff;font-weight:600;';
    ok.addEventListener('click', function () {
      closeCodeSheet();
      if (root) clearEditor(root);
      else channelClear();
    });
    row.appendChild(cancel);
    row.appendChild(ok);
    box.appendChild(title);
    box.appendChild(desc);
    box.appendChild(row);
    mask.appendChild(box);
    mask.addEventListener('click', function (e) { if (e.target === mask) closeCodeSheet(); });
    document.body.appendChild(mask);
  }

  function selectAllView(root) {
    if (root) {
      selectAll(root);
      note('已全选');
      return;
    }
    if (!captured.ready) { note(channelStatus()); return; }
    var text = decodeBytes(entryFile(captured.files).contents);
    openCodeSheet(null, text, '全选查看（可编辑，改完可直接替换）', true);
  }

  function findQuickEditIframe() {
    var frames = document.querySelectorAll('iframe');
    for (var i = 0; i < frames.length; i++) {
      var src = frames[i].getAttribute('src') || '';
      if (src.indexOf('quick-edit') !== -1 || src.indexOf('devprod.cloudflare.dev') !== -1) {
        return frames[i];
      }
    }
    return null;
  }

  var menuPanel = null;
  var menuOpen = false;
  var fabPos = null;

  function loadFabPos() {
    try {
      var raw = localStorage.getItem('cfw-fab-pos');
      if (raw) {
        var pos = JSON.parse(raw);
        if (typeof pos.x === 'number' && typeof pos.y === 'number') return pos;
      }
    } catch (e) {}
    return null;
  }

  function saveFabPos() {
    try { localStorage.setItem('cfw-fab-pos', JSON.stringify(fabPos)); } catch (e) {}
  }

  function clampFabPos() {
    var maxX = Math.max(4, window.innerWidth - 58);
    var maxY = Math.max(4, window.innerHeight - 58);
    fabPos.x = Math.min(Math.max(4, fabPos.x), maxX);
    fabPos.y = Math.min(Math.max(4, fabPos.y), maxY);
  }

  function applyFabPos() {
    if (!toolbar) return;
    if (!fabPos) {
      fabPos = loadFabPos() || {
        x: window.innerWidth - 68,
        y: window.innerHeight - 84
      };
    }
    clampFabPos();
    toolbar.style.left = fabPos.x + 'px';
    toolbar.style.top = fabPos.y + 'px';

    if (menuPanel) {
      var below = fabPos.y < window.innerHeight / 2;
      menuPanel.style.top = below ? '62px' : 'auto';
      menuPanel.style.bottom = below ? 'auto' : '62px';
      var alignLeft = fabPos.x < window.innerWidth / 2;
      menuPanel.style.left = alignLeft ? '0' : 'auto';
      menuPanel.style.right = alignLeft ? 'auto' : '0';
    }
  }

  function makeMenuItem(label, handler, danger) {
    var b = document.createElement('button');
    b.textContent = label;
    b.style.cssText =
      'display:block;width:100%;padding:12px 16px;font-size:14px;border:0;border-radius:10px;' +
      'text-align:left;background:transparent;color:' + (danger ? '#ff8a7a' : '#f5f5f7') + ';' +
      'font-family:system-ui,-apple-system,sans-serif;touch-action:manipulation;white-space:nowrap;';
    b.addEventListener('mousedown', function (e) { e.preventDefault(); });
    b.addEventListener('click', function () {
      setMenuOpen(false);
      handler(findEditorRoot());
    });
    return b;
  }

  function setMenuOpen(open) {
    menuOpen = open;
    if (menuPanel) menuPanel.style.display = open ? 'block' : 'none';
    if (toolbarButtons.fab) {
      toolbarButtons.fab.style.transform = open ? 'scale(.92)' : 'scale(1)';
    }
    if (open) refresh();
  }

  function buildToolbar() {
    toolbar = document.createElement('div');
    toolbar.id = 'cfw-toolbar';
    toolbar.style.cssText =
      'position:fixed;left:0;top:0;width:54px;height:54px;' +
      'z-index:2147483645;display:none;';

    menuPanel = document.createElement('div');
    menuPanel.style.cssText =
      'display:none;position:absolute;width:156px;padding:6px;box-sizing:border-box;' +
      'background:rgba(24,24,27,.94);border:1px solid rgba(255,255,255,.12);' +
      'border-radius:16px;box-shadow:0 12px 36px rgba(0,0,0,.45);' +
      '-webkit-backdrop-filter:blur(12px);backdrop-filter:blur(12px);';

    toolbarButtons = {
      select: makeMenuItem('全选查看', selectAllView),
      copy: makeMenuItem('复制全部', function (root) {
        if (!root) { channelCopy(); return; }
        copyAll(root);
      }),
      paste: makeMenuItem('粘贴替换', pasteReplace),
      clear: makeMenuItem('清空', confirmClear, true)
    };
    menuPanel.appendChild(toolbarButtons.select);
    menuPanel.appendChild(toolbarButtons.copy);
    menuPanel.appendChild(toolbarButtons.paste);
    menuPanel.appendChild(toolbarButtons.clear);

    var fab = document.createElement('button');
    fab.setAttribute('aria-label', '代码菜单');
    fab.innerHTML =
      '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#fff" ' +
      'stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">' +
      '<polyline points="8 6 3 12 8 18"></polyline>' +
      '<polyline points="16 6 21 12 16 18"></polyline></svg>';
    fab.style.cssText =
      'width:54px;height:54px;border:1px solid rgba(255,255,255,.35);border-radius:50%;' +
      'display:flex;align-items:center;justify-content:center;padding:0;' +
      'background:linear-gradient(145deg,#fb923c,#ea580c);' +
      'box-shadow:0 8px 24px rgba(234,88,12,.45),0 2px 6px rgba(0,0,0,.3);' +
      'touch-action:none;transition:transform .18s ease;cursor:pointer;';
    toolbarButtons.fab = fab;

    var drag = null;
    fab.addEventListener('pointerdown', function (e) {
      drag = {
        id: e.pointerId,
        startX: e.clientX, startY: e.clientY,
        origX: fabPos ? fabPos.x : 0, origY: fabPos ? fabPos.y : 0,
        moved: false
      };
      try { fab.setPointerCapture(e.pointerId); } catch (err) {}
    });
    fab.addEventListener('pointermove', function (e) {
      if (!drag || e.pointerId !== drag.id) return;
      var dx = e.clientX - drag.startX;
      var dy = e.clientY - drag.startY;
      if (!drag.moved && Math.abs(dx) + Math.abs(dy) < 8) return;
      drag.moved = true;
      if (menuOpen) setMenuOpen(false);
      fabPos = { x: drag.origX + dx, y: drag.origY + dy };
      applyFabPos();
      e.preventDefault();
    });
    function endDrag(e) {
      if (!drag || e.pointerId !== drag.id) return;
      var wasMoved = drag.moved;
      drag = null;
      if (wasMoved) {
        saveFabPos();
      } else {
        setMenuOpen(!menuOpen);
      }
    }
    fab.addEventListener('pointerup', endDrag);
    fab.addEventListener('pointercancel', function () { drag = null; });

    toolbar.appendChild(menuPanel);
    toolbar.appendChild(fab);
    document.body.appendChild(toolbar);
    applyFabPos();
  }

  function isEditorContext(root) {
    if (root) return true;

    return !!findQuickEditIframe();
  }

  function refresh() {
    if (!toolbar) buildToolbar();
    if (toolbar && !toolbar.isConnected && document.body) {
      document.body.appendChild(toolbar);
    }
    var root = findEditorRoot();
    var show = isEditorContext(root);
    if (!show && captured.ready && !root) {

      captured.ready = false;
      captured.port = null;
      captured.send = null;
      captured.inject = null;
      captured.files = [];
    }
    toolbar.style.display = show ? 'block' : 'none';
    if (!show && menuOpen) setMenuOpen(false);
    if (!show) return;
    applyFabPos();
    toolbarButtons.select.textContent = root ? '全选' : '全选查看';
  }

  document.addEventListener('focusin', function (e) {
    var root = e.target && e.target.closest ? e.target.closest('.monaco-editor') : null;
    if (root) lastFocusedRoot = root;
  }, true);

  var refreshTimer = null;
  var observer = new MutationObserver(function () {
    if (refreshTimer) return;
    refreshTimer = setTimeout(function () { refreshTimer = null; refresh(); }, 600);
  });
  function start() {
    refresh();
    if (document.body) observer.observe(document.body, { childList: true, subtree: true });
    setInterval(refresh, 1500);
  }

  if (document.body) start();
  else document.addEventListener('DOMContentLoaded', start);
})();
