// ==UserScript==
// @name         CF Workers Script
// @namespace    https://github.com/BrumeLointaine
// @version      2.4.0
// @description  手机上全选、复制、粘贴替换、清空、恢复上次 Cloudflare Workers 编辑器代码，支持 Via 浏览器，可拖动悬浮按钮
// @author       BrumeLointaine
// @license      MIT
// @match        https://dash.cloudflare.com/*
// @match        https://*.devprod.cloudflare.dev/*
// @match        https://quick-edit-cny.pages.dev/*
// @match        https://*.quick-edit-cny.pages.dev/*
// @grant        unsafeWindow
// @grant        GM_setClipboard
// @grant        GM_getValue
// @grant        GM_setValue
// @homepageURL  https://github.com/BrumeLointaine/cf-workers-via-script
// @supportURL   https://github.com/BrumeLointaine/cf-workers-via-script/issues
// @downloadURL  https://raw.githubusercontent.com/BrumeLointaine/cf-workers-via-script/main/cf-workers-script.user.js
// @updateURL    https://raw.githubusercontent.com/BrumeLointaine/cf-workers-via-script/main/cf-workers-script.user.js
// @run-at       document-start
// ==/UserScript==

(function () {
  'use strict';

  var pageWindow = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
  var lastFocusedRoot = null;
  var toolbar = null;
  var toolbarButtons = {};
  var isTopFrame = true;
  try { isTopFrame = window.self === window.top; } catch (e) { isTopFrame = false; }
  var parentAlive = false;
  var frameStartedAt = Date.now();

  // 油猴存储优先（父页面和 iframe 共用、且不落在站点 localStorage 里），
  // 不支持时退回 localStorage。只存字符串。
  function storageGet(key) {
    try {
      if (typeof GM_getValue === 'function') {
        var v = GM_getValue(key, null);
        if (typeof v === 'string' && v) return v;
      }
    } catch (e) {}
    try { return localStorage.getItem(key); } catch (e) { return null; }
  }
  function storageSet(key, value) {
    try {
      if (typeof GM_setValue === 'function') {
        GM_setValue(key, value);
        return true;
      }
    } catch (e) {}
    try { localStorage.setItem(key, value); return true; } catch (e) { return false; }
  }

  var captured = {
    port: null,
    send: null,
    name: '',
    entrypoint: '',
    files: null,
    ready: false,
    inject: null,
    lastEcho: null,
    entryPath: '',
    pathKey: '',
    sendSeq: 0
  };
  var OrigMC = null;
  var bridges = (typeof WeakMap !== 'undefined') ? new WeakMap() : null;

  function copyBytes(b) {
    if (ArrayBuffer.isView(b)) {
      // 按字节复制，DataView / 非 Uint8 视图也不会丢数据
      return new Uint8Array(new Uint8Array(b.buffer, b.byteOffset, b.byteLength));
    }
    if (b instanceof ArrayBuffer) return new Uint8Array(new Uint8Array(b));
    if (Array.isArray(b)) return Uint8Array.from(b);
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

  function currentEntry() {
    return captured.ready ? entryFile(captured.files) : null;
  }

  // 当前编辑页的标识（Worker 名 + 环境）。切到别的 Worker/环境后，
  // 旧通道捕获作废，避免把代码写进上一个 Worker。
  function editPathKey() {
    var m = String(location.pathname || '').match(/workers\/services\/edit\/([^/]+)\/([^/]+)/);
    return m ? m[1] + '/' + m[2] : '';
  }

  function clearCaptured() {
    captured.ready = false;
    captured.port = null;
    captured.send = null;
    captured.inject = null;
    captured.files = [];
    captured.name = '';
    captured.entrypoint = '';
    captured.entryPath = '';
    captured.pathKey = '';
    captured.lastEcho = null;
  }

  // 通道可用性统一检查：没捕获、已切走、没入口文件都给出明确提示。
  function ensureChannel(announce) {
    if (captured.ready && captured.pathKey) {
      var key = editPathKey();
      if (key && key !== captured.pathKey) clearCaptured();
    }
    if (!captured.ready || !captured.send) {
      if (announce !== false) note(channelStatus());
      return false;
    }
    if (!currentEntry()) {
      if (announce !== false) note('已捕获通道但没找到入口文件，退出编辑页重新进入再试');
      return false;
    }
    return true;
  }

  // 先精确匹配路径，后缀匹配只在唯一时才用，避免同名文件串话。
  function findFileMatch(files, rawPath, rel) {
    var i, suffix = [];
    for (i = 0; i < files.length; i++) {
      if (files[i].path === rawPath || files[i].path === rel) return files[i];
    }
    for (i = 0; i < files.length; i++) {
      if (rel && files[i].path.endsWith('/' + rel)) suffix.push(files[i]);
    }
    return suffix.length === 1 ? suffix[0] : null;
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
    var entry = entryFile(captured.files);
    captured.entryPath = entry ? entry.path : captured.entrypoint;
    captured.pathKey = editPathKey();
    captured.lastEcho = null;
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
      var found = findFileMatch(captured.files, body.path, rel);
      if (found) found.contents = copyBytes(body.contents);
      else {
        found = { path: rel, contents: copyBytes(body.contents) };
        captured.files.push(found);
      }
      if (found === currentEntry() || rel === captured.entryPath ||
          rel.endsWith('/' + captured.entrypoint)) {
        captured.entryPath = rel;
      }
      captured.lastEcho = { path: rel, text: decodeBytes(body.contents), time: Date.now() };
    } else if (msg.type === 'DeleteFile') {
      var delRel = String(body.path || '').replace(/^\//, '');
      if (captured.name && delRel.indexOf(captured.name + '/') === 0) {
        delRel = delRel.slice(captured.name.length + 1);
      }
      var victim = findFileMatch(captured.files, body.path, delRel);
      if (victim) {
        captured.files = captured.files.filter(function (f) { return f !== victim; });
      }
    } else if (msg.type === 'SetEntryPoint' && body.path) {
      var ep = String(body.path).replace(/^\//, '');
      if (captured.name && ep.indexOf(captured.name + '/') === 0) {
        ep = ep.slice(captured.name.length + 1);
      }
      captured.entrypoint = ep.split('/').pop();
      captured.entryPath = ep;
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
          // 先换 port2，换不成就不挂桥接监听，避免消息被重复转发
          Object.defineProperty(mc, 'port2', {
            configurable: true,
            get: function () { return editorSide; }
          });
          var forward = function (port, e) {
            try {
              var ports = e.ports && e.ports.length ? Array.prototype.slice.call(e.ports) : undefined;
              port.postMessage(e.data, ports);
            } catch (err) {
              try { port.postMessage(e.data); } catch (err2) {}
            }
          };
          real2.addEventListener('message', function (e) { forward(ourSide, e); });
          ourSide.addEventListener('message', function (e) {
            try { captureIncoming(real1, e.data); } catch (err) {}
            forward(real2, e);
          });
          real2.start();
          ourSide.start();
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

  // 只桥接可能属于编辑器的通道：iframe 里不劫持（通道是父页面建的），
  // dash 里也只在 Workers/Pages 相关路径下劫持，不碰其他页面功能。
  function shouldHookChannel() {
    if (!isTopFrame) return false;
    if (location.hostname !== 'dash.cloudflare.com') return true;
    var p = location.pathname || '';
    return p.indexOf('/workers/') !== -1 || p.indexOf('/pages/') !== -1 ||
      p.indexOf('quick-edit') !== -1;
  }

  (function installChannelHook() {
    try {
      OrigMC = pageWindow.MessageChannel;
      if (!OrigMC || pageWindow.__cfwMcHooked) return;
      pageWindow.__cfwMcHooked = true;
      var Patched = function () {
        var mc = new OrigMC();
        return shouldHookChannel() ? hookChannel(mc) : mc;
      };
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

  function legacyCopyText(text, restoreEl) {
    var selStart = null, selEnd = null;
    try {
      if (restoreEl && typeof restoreEl.selectionStart === 'number') {
        selStart = restoreEl.selectionStart;
        selEnd = restoreEl.selectionEnd;
      }
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0;';
      document.body.appendChild(ta);
      ta.select();
      ta.setSelectionRange(0, text.length);
      var ok = document.execCommand('copy');
      ta.remove();
      if (restoreEl) {
        restoreEl.focus();
        if (selStart !== null) {
          try { restoreEl.setSelectionRange(selStart, selEnd); } catch (e) {}
        }
      }
      return ok;
    } catch (e) { return false; }
  }

  // 统一复制：GM_setClipboard 最可靠，失败再降级到 clipboard API / execCommand。
  function copyText(text, done, restoreEl) {
    done = done || function (ok) {
      note(ok ? '已复制（' + text.length + ' 字符）' : '复制失败，长按文本手动复制');
    };
    try {
      if (typeof GM_setClipboard === 'function') {
        GM_setClipboard(text, 'text');
        done(true);
        return;
      }
    } catch (e) {}
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(
        function () { done(true); },
        function () { done(legacyCopyText(text, restoreEl)); }
      );
    } else {
      done(legacyCopyText(text, restoreEl));
    }
  }

  function channelCopy() {
    if (!ensureChannel()) return;
    var text = decodeBytes(currentEntry().contents);
    copyText(text, function (ok) {
      note(ok ? '已复制全部代码（' + text.length + ' 字符）' : '复制失败');
    });
  }

  // 替换/清空前把旧代码存一份（只留最近一次），菜单「恢复上次」可还原。
  var BACKUP_KEY = 'cfw-last-backup';
  function saveBackup(oldText, name, entrypoint) {
    if (typeof oldText !== 'string') return false;
    try {
      return storageSet(BACKUP_KEY, JSON.stringify({
        text: oldText,
        name: name || '',
        entrypoint: entrypoint || '',
        time: Date.now()
      }));
    } catch (e) { return false; }
  }
  function loadBackup() {
    try {
      var raw = storageGet(BACKUP_KEY);
      if (!raw) return null;
      var data = JSON.parse(raw);
      return data && typeof data.text === 'string' ? data : null;
    } catch (e) { return null; }
  }
  // 返回拼在结果提示后面的备份说明
  function backupCurrent(root) {
    var oldText = null, name = '', entrypoint = '';
    if (root) {
      var ed = monacoEditor(root);
      if (ed && typeof ed.getValue === 'function') {
        try { oldText = ed.getValue(); } catch (e) {}
      }
      name = captured.name || '当前编辑器';
      entrypoint = captured.entrypoint || '';
    } else if (currentEntry()) {
      oldText = decodeBytes(currentEntry().contents);
      name = captured.name;
      entrypoint = captured.entrypoint;
    }
    if (oldText === null) return '（旧代码没能备份）';
    return saveBackup(oldText, name, entrypoint)
      ? '，旧代码已备份（菜单可恢复上次）'
      : '（旧代码备份失败）';
  }

  function echoMatches(expectText) {
    var echo = captured.lastEcho;
    if (!echo || echo.text !== expectText) return false;
    return !captured.entrypoint || echo.path === captured.entryPath ||
      echo.path === captured.entrypoint ||
      echo.path.endsWith('/' + captured.entrypoint);
  }

  function channelSendFiles(files, label, expectText) {
    var seq = ++captured.sendSeq;
    captured.lastEcho = null;
    try {
      captured.send({
        type: 'WorkerLoaded',
        body: { name: captured.name, entrypoint: captured.entrypoint, files: copyFiles(files) }
      });
    } catch (e) {
      note('发送给编辑器失败，重新进入编辑页再试');
      return;
    }
    note(label + '，等编辑器确认…');
    var waited = 0;
    var timer = setInterval(function () {
      if (seq !== captured.sendSeq) { clearInterval(timer); return; }
      waited += 200;
      var confirmed = echoMatches(expectText);
      if (!confirmed && waited < 4000) return;
      clearInterval(timer);
      if (captured.inject) {
        try {
          captured.inject({
            type: 'UpdateFile',
            body: {
              path: '/' + String(captured.entryPath || captured.entrypoint).replace(/^\//, ''),
              contents: new TextEncoder().encode(expectText)
            }
          });
          var entry = currentEntry();
          if (entry) entry.contents = new TextEncoder().encode(expectText);
          note(confirmed
            ? label + '，编辑器已确认，可部署'
            : label + '，已通知后台更新草稿，部署前核对编辑器内容');
        } catch (e) {
          note(label + '，通知后台失败，手动在编辑器里动一下再部署');
        }
      } else {
        note(confirmed
          ? label + '，编辑器已回传确认，核对后手动部署'
          : label + '，若部署按钮是灰的，手动在编辑器里动一下');
      }
    }, 200);
  }

  function channelReplace(text, backupNote) {
    if (!ensureChannel()) return;
    var files = copyFiles(captured.files);
    entryFile(files).contents = new TextEncoder().encode(text);
    channelSendFiles(
      files,
      '已把新代码发给编辑器（' + text.length + ' 字符）' + (backupNote || ''),
      text
    );
  }

  function channelClear(backupNote) {
    if (!ensureChannel()) return;
    var files = copyFiles(captured.files);
    entryFile(files).contents = new Uint8Array(0);
    channelSendFiles(files, '已清空全部代码' + (backupNote || ''), '');
  }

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
        if (dom && (dom === root || root.contains(dom) || dom.contains(root))) return ed;
      }
      // 只有一个编辑器时才敢兜底；多个又对不上号，宁可不用也不能改错
      return editors.length === 1 ? editors[0] : null;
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

  var toastTimer = null;
  function note(msg) {
    try {
      if (!document.body) return;
      var toast = document.getElementById('cfw-toast');
      if (!toast) {
        toast = document.createElement('div');
        toast.id = 'cfw-toast';
        toast.style.cssText =
          'position:fixed;left:50%;transform:translateX(-50%);' +
          'bottom:calc(24px + env(safe-area-inset-bottom, 0px));z-index:2147483647;' +
          'max-width:88vw;box-sizing:border-box;padding:10px 14px;border-radius:10px;' +
          'background:rgba(24,24,27,.94);color:#f5f5f7;font-size:13px;line-height:1.5;' +
          'font-family:system-ui,-apple-system,sans-serif;text-align:center;' +
          'box-shadow:0 8px 28px rgba(0,0,0,.4);word-break:break-word;';
        toast.addEventListener('click', function () { toast.style.display = 'none'; });
        document.body.appendChild(toast);
      }
      toast.textContent = msg;
      toast.style.display = 'block';
      if (toastTimer) clearTimeout(toastTimer);
      toastTimer = setTimeout(function () { toast.style.display = 'none'; },
        msg.length > 40 ? 4500 : 2800);
    } catch (e) {}
  }

  function copyAll(root) {
    var ed = monacoEditor(root);
    if (ed && typeof ed.getValue === 'function') {
      var text = ed.getValue();
      copyText(text, function (ok) {
        if (ok) note('已复制全部代码（' + text.length + ' 字符）');
        else fallbackCopy(root);
      });
      return;
    }
    fallbackCopy(root);
  }

  function fallbackCopy(root) {
    var how = selectAll(root);
    var tryCopy = function () {
      var ok = false;
      try { ok = document.execCommand('copy'); } catch (e) {}
      note(ok ? '已全选并复制，去别处粘贴验证一下' : '已全选，复制可能没成功，长按选区试试复制');
    };
    // 合成 Ctrl+A 需要等编辑器处理完选区再复制
    if (how === 'key') setTimeout(tryCopy, 120);
    else tryCopy();
  }

  function visibleText(root) {
    var lines = root.querySelectorAll('.view-lines .view-line');
    var out = '';
    for (var i = 0; i < lines.length; i++) out += lines[i].textContent + '\n';
    return out.replace(/\s+/g, '');
  }

  function editorValue(ed) {
    try {
      return ed && typeof ed.getValue === 'function' ? ed.getValue() : null;
    } catch (e) { return null; }
  }

  function replaceWith(root, text, backupNote) {
    var suffix = backupNote || '';
    var ed = monacoEditor(root);
    if (ed && typeof ed.setValue === 'function') {
      try {
        ed.setValue(text);
        ed.focus();
        if (editorValue(ed) === text) {
          note('已替换全部代码（' + text.length + ' 字符）' + suffix + '，检查无误再部署');
          return;
        }
      } catch (e) {}
    }

    selectAll(root);
    var t = focusEditor(root);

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
    } catch (e) {}

    setTimeout(function () {
      // 能读到编辑器全文就按全文核对；读不到才看可见区首行，
      // 不再拿最后一行判断（长代码最后一行根本不在屏幕上）。
      var current = editorValue(ed);
      if (current === text) {
        note('已替换全部代码（' + text.length + ' 字符）' + suffix + '，检查无误再部署');
        return;
      }
      var firstLine = text.replace(/^\s+/, '').split('\n')[0].replace(/\s+/g, '');
      var seen = current !== null
        ? false
        : firstLine && visibleText(root).indexOf(firstLine.slice(0, 60)) !== -1;
      if (!seen) {
        try {
          selectAll(root);
          focusEditor(root);
          document.execCommand('insertText', false, text);
        } catch (e) {}
      }
      setTimeout(function () {
        if (editorValue(ed) === text) {
          note('已替换全部代码（' + text.length + ' 字符）' + suffix + '，检查无误再部署');
        } else {
          note('已执行替换（' + text.length + ' 字符）' + suffix + '，部署前务必检查首尾行');
        }
      }, 150);
    }, 250);
  }

  function sheetTheme() {
    var dark = false;
    try {
      dark = !!(window.matchMedia &&
        window.matchMedia('(prefers-color-scheme: dark)').matches);
    } catch (e) {}
    return dark
      ? { bg: '#1c1c1f', fg: '#f5f5f7', sub: '#a1a1aa', border: '#3f3f46', btnBg: '#2a2a2e', taBg: '#141416' }
      : { bg: '#fff', fg: '#111', sub: '#666', border: '#bbb', btnBg: '#f5f5f5', taBg: '#fff' };
  }

  function targetDesc(root) {
    if (root) {
      return captured.name
        ? '目标：' + captured.name + ' / ' + captured.entrypoint + '（当前编辑器）'
        : '目标：当前编辑器';
    }
    if (ensureChannel(false)) {
      return '目标：' + captured.name + ' / ' + captured.entrypoint +
        ' · 原代码 ' + decodeBytes(currentEntry().contents).length + ' 字符';
    }
    return channelStatus();
  }

  var sheetEscHandler = null;

  // mode: 'paste'（全选/清空框/粘贴）、'view' / 'restore'（全选/复制）
  function openCodeSheet(root, preset, titleText, autoSelect, mode, hint) {
    closeCodeSheet();
    var theme = sheetTheme();
    var mask = document.createElement('div');
    mask.id = 'cfw-mask';
    mask.style.cssText =
      'position:fixed;inset:0;z-index:2147483646;background:rgba(0,0,0,.55);' +
      'display:flex;align-items:center;justify-content:center;padding:14px;box-sizing:border-box;' +
      'font-family:system-ui,-apple-system,sans-serif;';

    var box = document.createElement('div');
    box.style.cssText =
      'background:' + theme.bg + ';color:' + theme.fg + ';border-radius:14px;padding:16px;' +
      'width:100%;max-width:560px;box-sizing:border-box;' +
      'max-height:calc(100vh - 28px);max-height:calc(100dvh - 28px);overflow-y:auto;' +
      'box-shadow:0 12px 40px rgba(0,0,0,.35);';

    var title = document.createElement('div');
    title.textContent = titleText;
    title.style.cssText = 'font-size:15px;font-weight:600;margin-bottom:4px;';

    var status = document.createElement('div');
    status.style.cssText = 'font-size:12px;color:' + theme.sub + ';margin-bottom:10px;line-height:1.5;word-break:break-word;';

    var ta = document.createElement('textarea');
    ta.placeholder = mode === 'paste' ? '长按这里粘贴新代码，或点下面「粘贴」' : '';
    ta.value = preset || '';
    ta.spellcheck = false;
    ta.style.cssText =
      'width:100%;height:38vh;height:38dvh;min-height:150px;box-sizing:border-box;' +
      'font-size:16px;line-height:1.45;background:' + theme.taBg + ';color:' + theme.fg + ';' +
      'border:1px solid ' + theme.border + ';border-radius:8px;padding:10px;' +
      'font-family:ui-monospace,Menlo,Consolas,monospace;';

    var baseDesc = targetDesc(root);
    function refreshStatus() {
      status.textContent = baseDesc + ' · 框里 ' + ta.value.length + ' 字符';
    }
    function statusMsg(msg) { status.textContent = msg; }
    ta.addEventListener('input', refreshStatus);
    refreshStatus();
    if (hint) statusMsg(hint);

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
        : 'flex:1;padding:12px;font-size:15px;border:1px solid ' + theme.border +
          ';border-radius:8px;background:' + theme.btnBg + ';color:' + theme.fg + ';';
      b.addEventListener('click', handler);
      return b;
    }

    var row1 = row();
    row1.appendChild(btn('全选', false, function () {
      ta.focus();
      ta.select();
      try { ta.setSelectionRange(0, ta.value.length); } catch (e) {}
      statusMsg('已全选（' + ta.value.length + ' 字符）');
    }));
    if (mode === 'paste') {
      row1.appendChild(btn('清空框', false, function () {
        ta.value = '';
        refreshStatus();
        ta.focus();
      }));
      row1.appendChild(btn('粘贴', false, function () {
        if (!(navigator.clipboard && navigator.clipboard.readText)) {
          statusMsg('浏览器不让脚本读剪贴板，长按文本框选「粘贴」');
          ta.focus();
          return;
        }
        navigator.clipboard.readText().then(
          function (text) {
            if (!text) {
              statusMsg('剪贴板是空的，先去复制新代码');
              return;
            }
            ta.value = text;
            refreshStatus();
            statusMsg('已粘贴（' + text.length + ' 字符），核对目标和首尾行再确认替换');
          },
          function () {
            statusMsg('没读到剪贴板（浏览器没给权限），长按文本框选「粘贴」');
            ta.focus();
          }
        );
      }));
    } else {
      row1.appendChild(btn('复制', false, function () {
        copyText(ta.value, null, ta);
      }));
    }

    var row2 = row();
    row2.style.cssText += 'position:sticky;bottom:0;background:' + theme.bg + ';padding:10px 0 2px;';
    row2.appendChild(btn('取消', false, closeCodeSheet));
    row2.appendChild(btn(mode === 'restore' ? '确认恢复' : '确认替换', true, function () {
      var text = ta.value;
      if (!text.trim() && mode !== 'restore') {
        statusMsg('框里还没有代码，先粘贴新代码');
        ta.focus();
        return;
      }
      if (!root && !ensureChannel()) {
        statusMsg(channelStatus());
        return;
      }
      var oldText = root
        ? editorValue(monacoEditor(root))
        : decodeBytes(currentEntry().contents);
      if (oldText !== null && text === oldText) {
        closeCodeSheet();
        note('和当前代码一样，没有替换');
        return;
      }
      var backupNote = backupCurrent(root);
      closeCodeSheet();
      if (root) replaceWith(root, text, backupNote);
      else channelReplace(text, backupNote);
    }));

    box.appendChild(title);
    box.appendChild(status);
    box.appendChild(ta);
    box.appendChild(row1);
    box.appendChild(row2);
    mask.appendChild(box);
    mask.addEventListener('click', function (e) { if (e.target === mask) closeCodeSheet(); });
    document.body.appendChild(mask);
    sheetEscHandler = function (e) { if (e.key === 'Escape') closeCodeSheet(); };
    document.addEventListener('keydown', sheetEscHandler);

    setTimeout(function () {
      if (autoSelect) {
        ta.focus();
        ta.select();
        try { ta.setSelectionRange(0, ta.value.length); } catch (e) {}
      } else if (mode === 'paste' && !ta.value) {
        ta.focus();
      }
      // 框里已有代码时不自动聚焦，免得键盘盖住确认按钮
    }, 60);
  }

  function closeCodeSheet() {
    var m = document.getElementById('cfw-mask');
    if (m) m.remove();
    if (sheetEscHandler) {
      document.removeEventListener('keydown', sheetEscHandler);
      sheetEscHandler = null;
    }
  }

  function pasteReplace(root) {
    if (navigator.clipboard && navigator.clipboard.readText) {
      navigator.clipboard.readText().then(
        function (text) {
          openCodeSheet(root, text || '', '粘贴替换', false, 'paste',
            text ? '' : '剪贴板是空的，先去复制新代码，或长按文本框粘贴');
        },
        function () {
          openCodeSheet(root, '', '粘贴替换', false, 'paste',
            '没读到剪贴板，点「粘贴」重试，或长按文本框粘贴');
        }
      );
    } else {
      openCodeSheet(root, '', '粘贴替换', false, 'paste',
        '浏览器不让脚本读剪贴板，长按文本框粘贴');
    }
  }

  function restoreLast(root) {
    var backup = loadBackup();
    if (!backup) {
      note('还没有备份，替换或清空过一次之后才有可恢复的旧代码');
      return;
    }
    var when = '';
    try { when = new Date(backup.time).toLocaleString(); } catch (e) {}
    var hint = '备份于 ' + when +
      (backup.name ? ' · ' + backup.name : '') +
      (backup.entrypoint ? ' / ' + backup.entrypoint : '') +
      ' · ' + backup.text.length + ' 字符。确认恢复前，当前代码也会先备份。';
    openCodeSheet(root, backup.text, '恢复上次代码', false, 'restore', hint);
  }

  function clearEditor(root, backupNote) {
    var suffix = backupNote || '';
    var ed = monacoEditor(root);
    if (ed && typeof ed.setValue === 'function') {
      try {
        ed.setValue('');
        ed.focus();
        if (editorValue(ed) === '') {
          note('已清空全部代码' + suffix);
          return;
        }
      } catch (e) {}
    }
    selectAll(root);
    sendKey(root, 'Delete', 'Delete', 46, false);
    setTimeout(function () {
      note(editorValue(ed) === ''
        ? '已清空全部代码' + suffix
        : '已执行清空' + suffix + '，检查编辑器是否真的空了');
    }, 200);
  }

  function confirmClear(root) {
    if (!root && !ensureChannel()) return;
    closeCodeSheet();
    var theme = sheetTheme();
    var mask = document.createElement('div');
    mask.id = 'cfw-mask';
    mask.style.cssText =
      'position:fixed;inset:0;z-index:2147483646;background:rgba(0,0,0,.55);' +
      'display:flex;align-items:center;justify-content:center;padding:14px;box-sizing:border-box;' +
      'font-family:system-ui,-apple-system,sans-serif;';
    var box = document.createElement('div');
    box.style.cssText =
      'background:' + theme.bg + ';color:' + theme.fg + ';border-radius:14px;padding:18px;' +
      'width:100%;max-width:420px;box-sizing:border-box;max-height:calc(100dvh - 28px);overflow-y:auto;' +
      'box-shadow:0 12px 40px rgba(0,0,0,.35);';
    var title = document.createElement('div');
    title.textContent = '清空全部代码？';
    title.style.cssText = 'font-size:16px;font-weight:600;margin-bottom:8px;';
    var desc = document.createElement('div');
    desc.textContent = targetDesc(root) +
      '。入口文件会被全部清空，清空前会自动备份，菜单「恢复上次」可还原。清空后不要直接部署。';
    desc.style.cssText = 'font-size:13px;line-height:1.6;color:' + theme.sub + ';';
    var row = document.createElement('div');
    row.style.cssText = 'display:flex;gap:10px;margin-top:16px;';
    var cancel = document.createElement('button');
    cancel.textContent = '取消';
    cancel.style.cssText = 'flex:1;padding:12px;font-size:15px;border:1px solid ' + theme.border +
      ';border-radius:8px;background:' + theme.btnBg + ';color:' + theme.fg + ';';
    cancel.addEventListener('click', closeCodeSheet);
    var ok = document.createElement('button');
    ok.textContent = '确认清空';
    ok.style.cssText = 'flex:1;padding:12px;font-size:15px;border:0;border-radius:8px;background:#d92d20;color:#fff;font-weight:600;';
    ok.addEventListener('click', function () {
      var backupNote = backupCurrent(root);
      closeCodeSheet();
      if (root) clearEditor(root, backupNote);
      else channelClear(backupNote);
    });
    row.appendChild(cancel);
    row.appendChild(ok);
    box.appendChild(title);
    box.appendChild(desc);
    box.appendChild(row);
    mask.appendChild(box);
    mask.addEventListener('click', function (e) { if (e.target === mask) closeCodeSheet(); });
    document.body.appendChild(mask);
    sheetEscHandler = function (e) { if (e.key === 'Escape') closeCodeSheet(); };
    document.addEventListener('keydown', sheetEscHandler);
  }

  function selectAllView(root) {
    if (root) {
      selectAll(root);
      note('已全选');
      return;
    }
    if (!ensureChannel()) return;
    var text = decodeBytes(currentEntry().contents);
    openCodeSheet(null, text, '全选查看（可编辑，改完可直接替换）', true, 'view');
  }

  function findQuickEditIframe() {
    var frames = document.querySelectorAll('iframe');
    for (var i = 0; i < frames.length; i++) {
      var src = frames[i].getAttribute('src') || '';
      if (src.indexOf('quick-edit') === -1 && src.indexOf('devprod.cloudflare.dev') === -1) {
        continue;
      }
      var r = frames[i].getBoundingClientRect();
      if (r.width <= 80 || r.height <= 80) continue;
      try {
        var cs = window.getComputedStyle(frames[i]);
        if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      } catch (e) {}
      return frames[i];
    }
    return null;
  }

  var menuPanel = null;
  var menuOpen = false;
  var fabPos = null;

  function loadFabPos() {
    try {
      var raw = storageGet('cfw-fab-pos');
      if (raw) {
        var pos = JSON.parse(raw);
        if (typeof pos.x === 'number' && typeof pos.y === 'number') return pos;
      }
    } catch (e) {}
    return null;
  }

  function saveFabPos() {
    storageSet('cfw-fab-pos', JSON.stringify(fabPos));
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
      restore: makeMenuItem('恢复上次', restoreLast),
      clear: makeMenuItem('清空', confirmClear, true)
    };
    menuPanel.appendChild(toolbarButtons.select);
    menuPanel.appendChild(toolbarButtons.copy);
    menuPanel.appendChild(toolbarButtons.paste);
    menuPanel.appendChild(toolbarButtons.restore);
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
    fab.addEventListener('pointercancel', function () {
      if (drag && drag.moved) saveFabPos();
      drag = null;
    });
    // 键盘 Enter/空格触发的 click 没有 pointer 事件，detail 为 0
    fab.addEventListener('click', function (e) {
      if (e.detail === 0) setMenuOpen(!menuOpen);
    });

    toolbar.appendChild(menuPanel);
    toolbar.appendChild(fab);
    document.body.appendChild(toolbar);
    applyFabPos();
  }

  function refresh() {
    if (!toolbar) buildToolbar();
    if (toolbar && !toolbar.isConnected && document.body) {
      document.body.appendChild(toolbar);
    }
    var root = findEditorRoot();
    var frame = root ? null : findQuickEditIframe();
    var inEditor = !!root || !!frame;
    // 父页面和 iframe 都注入时只留父页面那个悬浮球；
    // iframe 里等不到父页面信号（父页面没注入）才自己显示兜底。
    var show = inEditor &&
      (isTopFrame || (!parentAlive && Date.now() - frameStartedAt > 1800));
    if (captured.ready) ensureChannel(false);
    if (!inEditor && captured.ready && !root) clearCaptured();
    if (isTopFrame && frame && frame.contentWindow) {
      try {
        var origin = new URL(frame.getAttribute('src') || '', location.href).origin;
        frame.contentWindow.postMessage({ type: 'cfw-parent-alive' }, origin);
      } catch (e) {}
    }
    toolbar.style.display = show ? 'block' : 'none';
    if (!show && menuOpen) setMenuOpen(false);
    if (!show) return;
    applyFabPos();
    toolbarButtons.select.textContent = root ? '全选' : '全选查看';
  }

  if (!isTopFrame) {
    window.addEventListener('message', function (e) {
      if (e.source === window.parent &&
          e.origin === 'https://dash.cloudflare.com' &&
          e.data && e.data.type === 'cfw-parent-alive') {
        parentAlive = true;
        if (toolbar) toolbar.style.display = 'none';
        if (menuOpen) setMenuOpen(false);
      }
    });
  }

  document.addEventListener('focusin', function (e) {
    var root = e.target && e.target.closest ? e.target.closest('.monaco-editor') : null;
    if (root) lastFocusedRoot = root;
  }, true);

  var refreshTimer = null;
  var observer = new MutationObserver(function (records) {
    var internalOnly = records && records.length && records.every(function (r) {
      var t = r.target;
      return t && t.closest &&
        t.closest('#cfw-toolbar, #cfw-mask, #cfw-toast');
    });
    if (internalOnly || refreshTimer) return;
    refreshTimer = setTimeout(function () { refreshTimer = null; refresh(); }, 600);
  });
  function start() {
    refresh();
    if (document.body) observer.observe(document.body, { childList: true, subtree: true });
    setInterval(refresh, 2000);
  }

  if (document.body) start();
  else document.addEventListener('DOMContentLoaded', start);
})();
