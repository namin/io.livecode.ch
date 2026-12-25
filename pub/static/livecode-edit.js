(function () {
  'use strict';

  var Core = window.LivecodeEditCore;
  var cfgEl = document.getElementById('livecode-edit-config');
  if (!cfgEl || !Core) return;
  var CFG = JSON.parse(cfgEl.textContent);

  var DRAFT_KEY = 'io.livecode.ch:edit-draft:' + CFG.user + '/' + CFG.repo + '/' + (CFG.subdir || '_root');

  var originalSource = CFG.source;
  var isNewPage = !!CFG.is_new;
  var currentView = 'edit';
  var doc = null;

  // CodeMirror instances
  var liveEditors = {};      // uid -> CodeMirror
  var solEditors = {};       // uid -> CodeMirror
  var proseEditors = {};     // uid -> { cm, previewTimer }
  var scriptEditors = {};    // uid -> CodeMirror
  var rawEditor = null;
  var rawEditorDirty = false;
  var diffEditor = null;
  var envelopeEditor = null;
  var previewEditors = {};

  var draftSaveTimer = null;
  var toastTimer = null;

  // Helpers
  function cmModeFor(languageOrMode) {
    if (!languageOrMode || languageOrMode === 'null') return null;
    if (languageOrMode === 'c' || languageOrMode === 'java' || languageOrMode === 'scala') {
      return 'text/x-' + languageOrMode;
    }
    return languageOrMode;
  }

  function showToast(msg, kind) {
    var el = document.getElementById('lc-toast');
    el.textContent = msg;
    el.className = 'lc-toast show' + (kind ? ' ' + kind : '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      el.className = 'lc-toast';
    }, 3600);
  }

  function copyToClipboard(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text).catch(function () {
        fallbackCopy(text);
      });
    }
    fallbackCopy(text);
    return Promise.resolve();
  }

  function fallbackCopy(text) {
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); } catch (e) {}
    document.body.removeChild(ta);
  }

  function typesetMath(el) {
    if (window.MathJax && window.MathJax.Hub) {
      try {
        window.MathJax.Hub.Queue(['Typeset', window.MathJax.Hub, el]);
      } catch (e) {}
    }
  }

  function getCurrentSource() {
    if (currentView === 'raw' && rawEditor && rawEditorDirty) {
      return rawEditor.getValue();
    }
    return Core.serializeDocument(doc);
  }

  function hasUnsavedChanges() {
    return getCurrentSource() !== originalSource;
  }

  function scheduleDraftSave() {
    clearTimeout(draftSaveTimer);
    draftSaveTimer = setTimeout(function () {
      var cur = getCurrentSource();
      try {
        if (cur === originalSource) {
          window.localStorage.removeItem(DRAFT_KEY);
        } else {
          window.localStorage.setItem(DRAFT_KEY, JSON.stringify({
            source: cur,
            savedAt: new Date().toISOString(),
          }));
        }
      } catch (e) {}
    }, 400);
  }

  function updateStatusBadges() {
    var cur = getCurrentSource();
    var dirty = cur !== originalSource;
    var badge = document.getElementById('lc-badge-status');
    if (dirty) {
      badge.textContent = 'unsaved edits';
      badge.className = 'lc-badge lc-badge-dirty';
    } else {
      badge.textContent = isNewPage ? 'template' : 'clean';
      badge.className = 'lc-badge lc-badge-clean';
    }
    var newBadge = document.getElementById('lc-badge-new');
    newBadge.style.display = isNewPage ? '' : 'none';

    var diffInfo = Core.unifiedDiff(originalSource, cur, CFG.file_path);
    var tabCount = document.getElementById('lc-diff-tab-count');
    if (diffInfo.additions || diffInfo.deletions) {
      tabCount.textContent = '(+' + diffInfo.additions + '/-' + diffInfo.deletions + ')';
    } else {
      tabCount.textContent = '';
    }
  }

  function updateValidationBanner() {
    var issues = Core.validateDocument(doc);
    var banner = document.getElementById('lc-issues-banner');
    var countEl = document.getElementById('lc-issues-count');
    var listEl = document.getElementById('lc-issues-list');

    // Clear previous issue highlights
    $('.lc-cell-has-issue').removeClass('lc-cell-has-issue');
    $('.lc-id-input.invalid').removeClass('invalid');

    if (!issues.length) {
      banner.style.display = 'none';
      listEl.innerHTML = '';
      return;
    }

    countEl.textContent = String(issues.length);
    listEl.innerHTML = '';
    for (var i = 0; i < issues.length; i++) {
      (function (issue) {
        var li = document.createElement('li');
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'lc-issue-jump';
        btn.textContent = issue.message;
        btn.addEventListener('click', function () {
          if (currentView !== 'edit') switchView('edit');
          var cell = document.querySelector('.lc-cell[data-uid="' + issue.uid + '"]');
          if (cell) {
            cell.scrollIntoView({ behavior: 'smooth', block: 'center' });
            cell.classList.remove('lc-cell-flash');
            void cell.offsetWidth;
            cell.classList.add('lc-cell-flash');
          }
        });
        li.appendChild(btn);
        listEl.appendChild(li);

        var cellEl = document.querySelector('.lc-cell[data-uid="' + issue.uid + '"]');
        if (cellEl) {
          cellEl.classList.add('lc-cell-has-issue');
          if (issue.severity === 'error') {
            var idInput = cellEl.querySelector('.lc-id-input');
            if (idInput) idInput.classList.add('invalid');
          }
        }
      })(issues[i]);
    }
    banner.style.display = '';
  }

  function markDocChanged() {
    updateStatusBadges();
    updateValidationBanner();
    scheduleDraftSave();
  }

  // Safely evaluate page-level script hooks (livecode_html_extra / livecode_process_data)
  function loadScriptHooksFromDoc() {
    window.livecode_html_extra = undefined;
    window.livecode_process_data = undefined;
    for (var i = 0; i < doc.blocks.length; i++) {
      var b = doc.blocks[i];
      if (b.type === 'script' && /livecode_(html_extra|process_data)/.test(b.code || '')) {
        try {
          // Run in global scope so function declarations become window.livecode_*
          (0, eval)(b.code);
        } catch (e) {
          // Ignore non-standalone scripts in edit mode
        }
      }
    }
  }

  // Collect all live IDs currently in doc
  function getAllLiveIds() {
    var ids = [];
    var seen = {};
    for (var i = 0; i < doc.blocks.length; i++) {
      var b = doc.blocks[i];
      if (b.type === 'live' && b.id && !seen[b.id]) {
        seen[b.id] = true;
        ids.push(b.id);
      }
    }
    return ids;
  }

  function getLiveCodeById(id) {
    for (var i = 0; i < doc.blocks.length; i++) {
      var b = doc.blocks[i];
      if (b.type === 'live' && b.id === id) {
        if (liveEditors[b.uid]) return liveEditors[b.uid].getValue();
        return b.code || '';
      }
    }
    return null;
  }

  function refreshAllDepControls() {
    var allIds = getAllLiveIds();
    var idSet = {};
    for (var i = 0; i < allIds.length; i++) idSet[allIds[i]] = true;

    for (var j = 0; j < doc.blocks.length; j++) {
      var b = doc.blocks[j];
      if (b.type !== 'live') continue;
      var cellEl = document.querySelector('.lc-cell[data-uid="' + b.uid + '"]');
      if (!cellEl) continue;
      renderLibArea(cellEl.querySelector('.lc-lib-area'), b, allIds, idSet);
    }
  }

  function renderLibArea(container, block, allIds, idSet) {
    if (!container) return;
    if (!allIds) {
      allIds = getAllLiveIds();
      idSet = {};
      for (var k = 0; k < allIds.length; k++) idSet[allIds[k]] = true;
    }
    container.innerHTML = '';

    var lbl = document.createElement('span');
    lbl.className = 'lc-lib-label';
    lbl.textContent = 'lib:';
    container.appendChild(lbl);

    for (var i = 0; i < block.libs.length; i++) {
      (function (idx, depId) {
        var pill = document.createElement('span');
        var missing = !idSet[depId] || depId === block.id;
        pill.className = 'lc-lib-pill' + (missing ? ' broken' : '');
        if (missing) {
          pill.title = depId === block.id
            ? 'Self-reference in data-lib'
            : 'No live block with id "' + depId + '" on this page';
        }
        var txt = document.createElement('span');
        txt.textContent = depId;
        pill.appendChild(txt);

        var rm = document.createElement('button');
        rm.type = 'button';
        rm.title = 'Remove ' + depId;
        rm.innerHTML = '&times;';
        rm.addEventListener('click', function () {
          block.libs.splice(idx, 1);
          block.dirty = true;
          renderLibArea(container, block);
          markDocChanged();
        });
        pill.appendChild(rm);
        container.appendChild(pill);
      })(i, block.libs[i]);
    }

    var sel = document.createElement('select');
    sel.className = 'lc-dep-select';
    sel.title = 'Add a data-lib dependency';
    var opt0 = document.createElement('option');
    opt0.value = '';
    opt0.textContent = '+ dep';
    sel.appendChild(opt0);

    for (var m = 0; m < allIds.length; m++) {
      var cand = allIds[m];
      if (cand === block.id) continue;
      var opt = document.createElement('option');
      opt.value = cand;
      opt.textContent = cand;
      sel.appendChild(opt);
    }

    sel.addEventListener('change', function () {
      var chosen = sel.value;
      if (!chosen) return;
      block.libs.push(chosen);
      block.dirty = true;
      renderLibArea(container, block);
      markDocChanged();
    });
    container.appendChild(sel);

    // Quick "+ prev" helper to add the immediately preceding live block
    var prevLive = findPreviousLiveBlock(block.uid);
    if (prevLive && prevLive.id && block.libs.indexOf(prevLive.id) === -1) {
      var prevBtn = document.createElement('button');
      prevBtn.type = 'button';
      prevBtn.className = 'lc-btn lc-btn-sm';
      prevBtn.textContent = '+ ' + prevLive.id;
      prevBtn.title = 'Append previous live block "' + prevLive.id + '" to data-lib';
      prevBtn.addEventListener('click', function () {
        block.libs.push(prevLive.id);
        block.dirty = true;
        renderLibArea(container, block);
        markDocChanged();
      });
      container.appendChild(prevBtn);
    }
  }

  function findBlockIndex(uid) {
    for (var i = 0; i < doc.blocks.length; i++) {
      if (doc.blocks[i].uid === uid) return i;
    }
    return -1;
  }

  function findPreviousLiveBlock(uid) {
    var idx = findBlockIndex(uid);
    for (var i = idx - 1; i >= 0; i--) {
      if (doc.blocks[i].type === 'live') return doc.blocks[i];
    }
    return null;
  }

  function createInsertBar(index, alwaysVisible) {
    var bar = document.createElement('div');
    bar.className = 'lc-insert-bar' + (alwaysVisible ? ' always-visible' : '');

    var addProse = document.createElement('button');
    addProse.type = 'button';
    addProse.innerHTML = '<i class="fa fa-plus"></i> Prose';
    addProse.addEventListener('click', function () {
      var nb = Core.createProseBlock('<p></p>');
      if (index === 0) nb.gapBefore = '\n';
      doc.blocks.splice(index, 0, nb);
      renderAllCells();
      markDocChanged();
      openProseEditor(nb.uid, true);
    });

    var addLive = document.createElement('button');
    addLive.type = 'button';
    addLive.innerHTML = '<i class="fa fa-plus"></i> Live Code';
    addLive.addEventListener('click', function () {
      var newId = Core.suggestNextLiveId(doc, 'ex');
      var nb = Core.createLiveBlock({ id: newId });
      if (index === 0) nb.gapBefore = '\n';
      doc.blocks.splice(index, 0, nb);
      renderAllCells();
      markDocChanged();
      if (liveEditors[nb.uid]) {
        liveEditors[nb.uid].focus();
      }
    });

    bar.appendChild(addProse);
    bar.appendChild(addLive);
    return bar;
  }

  function moveBlock(uid, delta) {
    var idx = findBlockIndex(uid);
    var target = idx + delta;
    if (idx === -1 || target < 0 || target >= doc.blocks.length) return;
    // Normalize gaps so moved blocks stay cleanly separated
    var item = doc.blocks.splice(idx, 1)[0];
    if (!item.gapBefore || item.gapBefore === '') item.gapBefore = '\n\n';
    doc.blocks.splice(target, 0, item);
    renderAllCells();
    markDocChanged();
  }

  function deleteBlock(uid) {
    var idx = findBlockIndex(uid);
    if (idx === -1) return;
    var blk = doc.blocks[idx];
    if (blk.type === 'live' && blk.id) {
      // Check if any other block references this id
      var refs = [];
      for (var i = 0; i < doc.blocks.length; i++) {
        if (doc.blocks[i].type === 'live' && doc.blocks[i].uid !== uid) {
          if ((doc.blocks[i].libs || []).indexOf(blk.id) !== -1) {
            refs.push(doc.blocks[i].id || doc.blocks[i].uid);
          }
        }
      }
      if (refs.length && !window.confirm('Delete live block "' + blk.id + '"? It is referenced in data-lib by: ' + refs.join(', '))) {
        return;
      }
    }
    doc.blocks.splice(idx, 1);
    renderAllCells();
    markDocChanged();
  }

  function duplicateBlock(uid) {
    var idx = findBlockIndex(uid);
    if (idx === -1) return;
    var orig = doc.blocks[idx];
    if (orig.type === 'live') {
      var copy = Core.createLiveBlock({
        id: Core.suggestNextLiveId(doc, orig.id ? orig.id.replace(/\d+$/, '') || 'ex' : 'ex'),
        libs: orig.libs ? orig.libs.slice() : [],
        mode: orig.mode,
        norun: orig.norun,
        hidden: orig.hidden,
        exo: orig.exo,
        code: orig.code,
      });
      copy.hadEncodedGt = orig.hadEncodedGt;
      if (orig.exo && orig.solution && copy.solution) {
        copy.solution.code = orig.solution.code;
      }
      doc.blocks.splice(idx + 1, 0, copy);
      renderAllCells();
      markDocChanged();
    }
  }

  // Formatting helper for prose CodeMirror
  function wrapOrInsertSelection(cm, before, after, placeholder) {
    var sel = cm.getSelection();
    if (sel) {
      cm.replaceSelection(before + sel + after, 'around');
    } else {
      var cur = cm.getCursor();
      var text = before + (placeholder || '') + after;
      cm.replaceRange(text, cur);
      if (placeholder) {
        cm.setSelection(
          { line: cur.line, ch: cur.ch + before.length },
          { line: cur.line, ch: cur.ch + before.length + placeholder.length }
        );
      } else {
        cm.setCursor({ line: cur.line, ch: cur.ch + before.length });
      }
    }
    cm.focus();
  }

  function openProseEditor(uid, focusEditor) {
    var idx = findBlockIndex(uid);
    if (idx === -1) return;
    var block = doc.blocks[idx];
    var cellEl = document.querySelector('.lc-cell[data-uid="' + uid + '"]');
    if (!cellEl || proseEditors[uid]) return;

    cellEl.classList.add('lc-cell-editing');
    var displayEl = cellEl.querySelector('.lc-prose-display');
    displayEl.style.display = 'none';

    var wrap = document.createElement('div');
    wrap.className = 'lc-prose-editor-wrap';

    // Toolbar
    var tb = document.createElement('div');
    tb.className = 'lc-prose-toolbar';
    var leftGrp = document.createElement('div');
    leftGrp.className = 'lc-prose-toolbar-group';

    var fmtButtons = [
      { label: 'H2', before: '<h2>', after: '</h2>', ph: 'Heading' },
      { label: 'H3', before: '<h3>', after: '</h3>', ph: 'Subheading' },
      { label: '<p>', before: '<p>', after: '</p>', ph: 'Paragraph text' },
      { label: 'code', before: '<code>', after: '</code>', ph: 'expr' },
      { label: 'em', before: '<em>', after: '</em>', ph: 'emphasis' },
      { label: 'b', before: '<b>', after: '</b>', ph: 'bold' },
      { label: 'link', before: '<a href="https://">', after: '</a>', ph: 'link text' },
      { label: 'ul', before: '<ul>\n  <li>', after: '</li>\n</ul>', ph: 'item' },
      { label: '\\(x\\)', before: '\\(', after: '\\)', ph: 'x' },
      { label: '$$', before: '$$\n', after: '\n$$', ph: 'E = mc^2' },
    ];

    var cm = null;
    for (var i = 0; i < fmtButtons.length; i++) {
      (function (cfg) {
        var b = document.createElement('button');
        b.type = 'button';
        b.className = 'lc-fmt-btn';
        b.textContent = cfg.label;
        b.addEventListener('click', function () {
          if (cm) wrapOrInsertSelection(cm, cfg.before, cfg.after, cfg.ph);
        });
        leftGrp.appendChild(b);
      })(fmtButtons[i]);
    }

    // Split & insert code cell right at cursor!
    var splitBtn = document.createElement('button');
    splitBtn.type = 'button';
    splitBtn.className = 'lc-fmt-btn lc-fmt-btn-accent';
    splitBtn.innerHTML = '<i class="fa fa-scissors"></i> Split &amp; Insert Code';
    splitBtn.title = 'Split this prose block at the cursor and insert a new live code block';
    splitBtn.addEventListener('click', function () {
      if (!cm) return;
      var full = cm.getValue();
      var offset = cm.indexFromPos(cm.getCursor());
      var before = full.slice(0, offset).replace(/[ \t\r\n]+$/, '');
      var after = full.slice(offset).replace(/^[ \t\r\n]+/, '');
      closeProseEditor(uid);
      var curIdx = findBlockIndex(uid);
      var newBlocks = [];
      if (before) {
        var b1 = Core.createProseBlock(before);
        b1.gapBefore = block.gapBefore;
        newBlocks.push(b1);
      }
      var newLive = Core.createLiveBlock({ id: Core.suggestNextLiveId(doc, 'ex') });
      if (!before) newLive.gapBefore = block.gapBefore;
      newBlocks.push(newLive);
      if (after) {
        newBlocks.push(Core.createProseBlock(after));
      }
      Array.prototype.splice.apply(doc.blocks, [curIdx, 1].concat(newBlocks));
      renderAllCells();
      markDocChanged();
      if (liveEditors[newLive.uid]) liveEditors[newLive.uid].focus();
    });
    leftGrp.appendChild(splitBtn);

    var rightGrp = document.createElement('div');
    rightGrp.className = 'lc-prose-toolbar-group';

    var doneBtn = document.createElement('button');
    doneBtn.type = 'button';
    doneBtn.className = 'lc-btn lc-btn-sm lc-btn-primary';
    doneBtn.innerHTML = '<i class="fa fa-check"></i> Done';
    doneBtn.addEventListener('click', function () {
      closeProseEditor(uid);
    });
    rightGrp.appendChild(doneBtn);

    tb.appendChild(leftGrp);
    tb.appendChild(rightGrp);
    wrap.appendChild(tb);

    var cmHost = document.createElement('div');
    wrap.appendChild(cmHost);

    var previewBox = document.createElement('div');
    previewBox.className = 'lc-prose-live-preview';
    var pvLbl = document.createElement('div');
    pvLbl.className = 'lc-prose-preview-label';
    pvLbl.textContent = 'Live Preview';
    var pvContent = document.createElement('div');
    pvContent.innerHTML = block.html;
    previewBox.appendChild(pvLbl);
    previewBox.appendChild(pvContent);
    wrap.appendChild(previewBox);

    cellEl.appendChild(wrap);

    cm = CodeMirror(cmHost, {
      value: block.html,
      mode: 'htmlmixed',
      lineNumbers: true,
      lineWrapping: true,
      extraKeys: {
        Esc: function () { closeProseEditor(uid); },
        'Ctrl-Enter': function () { closeProseEditor(uid); },
        'Cmd-Enter': function () { closeProseEditor(uid); },
      },
    });

    var state = { cm: cm, previewTimer: null };
    proseEditors[uid] = state;

    cm.on('change', function () {
      var val = cm.getValue();
      if (val !== block.html) {
        block.html = val;
        block.dirty = (block.html !== block.raw);
        markDocChanged();
      }
      clearTimeout(state.previewTimer);
      state.previewTimer = setTimeout(function () {
        pvContent.innerHTML = val;
        typesetMath(pvContent);
      }, 220);
    });

    typesetMath(pvContent);
    if (focusEditor) {
      setTimeout(function () { cm.refresh(); cm.focus(); }, 10);
    }
  }

  function closeProseEditor(uid) {
    var state = proseEditors[uid];
    if (!state) return;
    clearTimeout(state.previewTimer);
    delete proseEditors[uid];

    var idx = findBlockIndex(uid);
    var cellEl = document.querySelector('.lc-cell[data-uid="' + uid + '"]');
    if (!cellEl) return;

    var wrap = cellEl.querySelector('.lc-prose-editor-wrap');
    if (wrap) wrap.remove();
    cellEl.classList.remove('lc-cell-editing');

    var displayEl = cellEl.querySelector('.lc-prose-display');
    if (idx !== -1) {
      displayEl.innerHTML = doc.blocks[idx].html;
    }
    displayEl.style.display = '';
    typesetMath(displayEl);
  }

  function renderProseCell(block) {
    var cell = document.createElement('div');
    cell.className = 'lc-cell lc-cell-prose';
    cell.setAttribute('data-uid', block.uid);

    var hoverBar = document.createElement('div');
    hoverBar.className = 'lc-prose-hover-bar';

    var editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'lc-btn lc-btn-sm';
    editBtn.innerHTML = '<i class="fa fa-pencil"></i> Edit HTML';
    editBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      openProseEditor(block.uid, true);
    });

    var upBtn = document.createElement('button');
    upBtn.type = 'button';
    upBtn.className = 'lc-btn lc-btn-sm';
    upBtn.title = 'Move block up';
    upBtn.innerHTML = '&uarr;';
    upBtn.addEventListener('click', function (e) { e.stopPropagation(); moveBlock(block.uid, -1); });

    var downBtn = document.createElement('button');
    downBtn.type = 'button';
    downBtn.className = 'lc-btn lc-btn-sm';
    downBtn.title = 'Move block down';
    downBtn.innerHTML = '&darr;';
    downBtn.addEventListener('click', function (e) { e.stopPropagation(); moveBlock(block.uid, 1); });

    var delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'lc-btn lc-btn-sm lc-btn-danger';
    delBtn.title = 'Delete prose block';
    delBtn.innerHTML = '&times;';
    delBtn.addEventListener('click', function (e) { e.stopPropagation(); deleteBlock(block.uid); });

    hoverBar.appendChild(editBtn);
    hoverBar.appendChild(upBtn);
    hoverBar.appendChild(downBtn);
    hoverBar.appendChild(delBtn);
    cell.appendChild(hoverBar);

    var display = document.createElement('div');
    display.className = 'lc-prose-display';
    display.innerHTML = block.html;
    display.addEventListener('click', function (e) {
      if (e.target && e.target.closest && e.target.closest('a, button, input, select')) return;
      openProseEditor(block.uid, true);
    });
    cell.appendChild(display);
    return cell;
  }

  function updateLiveKindBadge(cellEl, block) {
    var badge = cellEl.querySelector('.lc-cell-kind');
    cellEl.classList.toggle('lc-is-hidden', !!block.hidden);
    if (block.hidden) {
      badge.textContent = block.norun ? 'HIDDEN · NORUN' : 'HIDDEN';
      badge.className = 'lc-cell-kind kind-hidden';
    } else if (block.exo) {
      badge.textContent = 'EXERCISE';
      badge.className = 'lc-cell-kind kind-exo';
    } else if (block.norun) {
      badge.textContent = 'NORUN';
      badge.className = 'lc-cell-kind kind-norun';
    } else {
      badge.textContent = 'LIVE';
      badge.className = 'lc-cell-kind';
    }
    var runBtn = cellEl.querySelector('.lc-run-btn');
    if (runBtn) {
      if (block.norun || block.hidden) {
        runBtn.className = 'lc-run-btn lc-run-btn-muted';
        runBtn.innerHTML = '<i class="fa fa-play-circle-o icon"></i> Test run';
      } else {
        runBtn.className = 'lc-run-btn';
        runBtn.innerHTML = '<i class="fa fa-play-circle-o icon"></i>';
      }
    }
  }

  function runLiveSnippet(block, runBtn, outputEl, extraContainer) {
    runBtn.classList.add('running');
    outputEl.classList.remove('lc-run-error');
    outputEl.textContent = 'Running...';

    var libParts = [];
    var missing = [];
    for (var i = 0; i < (block.libs || []).length; i++) {
      var depId = block.libs[i];
      var code = getLiveCodeById(depId);
      if (code === null) {
        missing.push(depId);
      } else {
        libParts.push(code);
      }
    }
    if (missing.length) {
      showToast('Warning: missing data-lib id(s): ' + missing.join(', '), 'error');
    }

    var preTxt = libParts.join('\n');
    var mainTxt = liveEditors[block.uid] ? liveEditors[block.uid].getValue() : (block.code || '');

    if (typeof window.livecode_html_extra === 'function' && extraContainer) {
      extraContainer.innerHTML = window.livecode_html_extra(block.id);
    }

    $.post('/api/run/' + CFG.user + '/' + CFG.repo + window.location.search, {
      pre: preTxt,
      main: mainTxt,
      post: '',
    }).done(function (data) {
      if (typeof window.livecode_process_data === 'function') {
        try {
          data = window.livecode_process_data(block.id, data);
        } catch (e) {}
      }
      outputEl.textContent = data;
      $(outputEl).trigger('contentchanged');
      runBtn.classList.remove('running');
    }).fail(function (xhr) {
      outputEl.classList.add('lc-run-error');
      var body = (xhr.responseText || '').trim();
      if (/^<!doctype|^<html/i.test(body)) {
        body = xhr.statusText || 'server error';
      }
      outputEl.textContent = 'Run failed (' + xhr.status + '): ' + (body || xhr.statusText || 'network error');
      runBtn.classList.remove('running');
    });
  }

  function renderLiveCell(block) {
    var cell = document.createElement('div');
    cell.className = 'lc-cell lc-cell-live' + (block.hidden ? ' lc-is-hidden' : '');
    cell.setAttribute('data-uid', block.uid);

    // Header bar
    var bar = document.createElement('div');
    bar.className = 'lc-cell-bar';

    var barLeft = document.createElement('div');
    barLeft.className = 'lc-cell-bar-left';

    var kindBadge = document.createElement('span');
    kindBadge.className = 'lc-cell-kind';
    barLeft.appendChild(kindBadge);

    var idInput = document.createElement('input');
    idInput.type = 'text';
    idInput.className = 'lc-id-input';
    idInput.value = block.id || '';
    idInput.placeholder = 'snippet id';
    idInput.title = 'Unique snippet id (used in data-lib)';
    idInput.addEventListener('input', function () {
      var oldId = block.id;
      block.id = idInput.value.trim();
      block.dirty = true;
      if (block.solution && (!block.solution.id || block.solution.id === 'sol-' + oldId)) {
        block.solution.id = 'sol-' + block.id;
        block.solution.dirty = true;
        var solTitle = cell.querySelector('.lc-sol-id-label');
        if (solTitle) solTitle.textContent = block.solution.id;
      }
      refreshAllDepControls();
      markDocChanged();
    });
    barLeft.appendChild(idInput);

    var libArea = document.createElement('div');
    libArea.className = 'lc-lib-area';
    barLeft.appendChild(libArea);

    var barRight = document.createElement('div');
    barRight.className = 'lc-cell-bar-right';

    function makeFlag(label, prop, onToggle) {
      var l = document.createElement('label');
      l.className = 'lc-flag-label';
      var cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = !!block[prop];
      cb.addEventListener('change', function () {
        block[prop] = cb.checked;
        block.dirty = true;
        updateLiveKindBadge(cell, block);
        if (onToggle) onToggle(cb.checked);
        markDocChanged();
      });
      l.appendChild(cb);
      l.appendChild(document.createTextNode(label));
      return l;
    }

    barRight.appendChild(makeFlag('norun', 'norun'));
    barRight.appendChild(makeFlag('hidden', 'hidden'));

    // Mode selector
    var modeSel = document.createElement('select');
    modeSel.className = 'lc-mode-select';
    modeSel.title = 'Optional data-mode syntax override';
    var knownModes = [
      { value: '', label: 'mode: ' + (CFG.language || 'default') },
      { value: 'text/x-sh', label: 'shell (text/x-sh)' },
      { value: 'text/x-java', label: 'java (text/x-java)' },
      { value: 'text/x-scala', label: 'scala (text/x-scala)' },
      { value: 'scheme', label: 'scheme' },
      { value: 'twelf', label: 'twelf' },
      { value: 'commonlisp', label: 'commonlisp' },
      { value: 'htmlmixed', label: 'html' },
      { value: 'javascript', label: 'javascript' },
    ];
    var foundMode = false;
    for (var mi = 0; mi < knownModes.length; mi++) {
      var mo = document.createElement('option');
      mo.value = knownModes[mi].value;
      mo.textContent = knownModes[mi].label;
      if (knownModes[mi].value === (block.mode || '')) {
        mo.selected = true;
        foundMode = true;
      }
      modeSel.appendChild(mo);
    }
    if (!foundMode && block.mode) {
      var customOpt = document.createElement('option');
      customOpt.value = block.mode;
      customOpt.textContent = block.mode;
      customOpt.selected = true;
      modeSel.appendChild(customOpt);
    }
    modeSel.addEventListener('change', function () {
      block.mode = modeSel.value;
      block.dirty = true;
      var cm = liveEditors[block.uid];
      if (cm) cm.setOption('mode', cmModeFor(block.mode || CFG.language));
      markDocChanged();
    });

    // Solution panel holder (wired up with exo toggle)
    var solPanel = document.createElement('div');
    solPanel.className = 'lc-sol-panel';
    solPanel.style.display = block.exo ? '' : 'none';

    function ensureSolEditor() {
      if (!block.solution) {
        block.solution = {
          id: 'sol-' + (block.id || 'ex'),
          gapBefore: '\n',
          raw: '',
          dirty: true,
          code: '',
          leadingNewline: true,
          trailingNewline: true,
          hadEncodedGt: block.hadEncodedGt,
        };
      }
      if (solEditors[block.uid]) return;
      solPanel.innerHTML = '';
      var solBar = document.createElement('div');
      solBar.className = 'lc-sol-bar';
      solBar.innerHTML = '<span><i class="fa fa-check-circle-o"></i> Exercise Solution (<code class="lc-sol-id-label">' +
        (block.solution.id || ('sol-' + block.id)) + '</code>)</span>';
      solPanel.appendChild(solBar);

      var solHost = document.createElement('div');
      solPanel.appendChild(solHost);

      var scm = CodeMirror(solHost, {
        value: block.solution.code || '',
        mode: cmModeFor(block.mode || CFG.language),
        tabMode: 'indent',
        lineNumbers: true,
        extraKeys: { Tab: false, 'Shift-Tab': false },
      });
      scm.on('change', function () {
        block.solution.code = scm.getValue();
        block.solution.dirty = true;
        markDocChanged();
      });
      solEditors[block.uid] = scm;
    }

    barRight.appendChild(makeFlag('exo', 'exo', function (checked) {
      solPanel.style.display = checked ? '' : 'none';
      if (checked) {
        ensureSolEditor();
        setTimeout(function () {
          if (solEditors[block.uid]) solEditors[block.uid].refresh();
        }, 10);
      }
    }));

    barRight.appendChild(modeSel);

    var upBtn = document.createElement('button');
    upBtn.type = 'button';
    upBtn.className = 'lc-btn lc-btn-sm';
    upBtn.title = 'Move up';
    upBtn.innerHTML = '&uarr;';
    upBtn.addEventListener('click', function () { moveBlock(block.uid, -1); });

    var downBtn = document.createElement('button');
    downBtn.type = 'button';
    downBtn.className = 'lc-btn lc-btn-sm';
    downBtn.title = 'Move down';
    downBtn.innerHTML = '&darr;';
    downBtn.addEventListener('click', function () { moveBlock(block.uid, 1); });

    var dupBtn = document.createElement('button');
    dupBtn.type = 'button';
    dupBtn.className = 'lc-btn lc-btn-sm';
    dupBtn.title = 'Duplicate code block';
    dupBtn.innerHTML = '<i class="fa fa-files-o"></i>';
    dupBtn.addEventListener('click', function () { duplicateBlock(block.uid); });

    var delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'lc-btn lc-btn-sm lc-btn-danger';
    delBtn.title = 'Delete code block';
    delBtn.innerHTML = '&times;';
    delBtn.addEventListener('click', function () { deleteBlock(block.uid); });

    barRight.appendChild(upBtn);
    barRight.appendChild(downBtn);
    barRight.appendChild(dupBtn);
    barRight.appendChild(delBtn);

    bar.appendChild(barLeft);
    bar.appendChild(barRight);
    cell.appendChild(bar);

    // CodeMirror host
    var cmHost = document.createElement('div');
    cmHost.className = 'lc-live-cm-host';
    cell.appendChild(cmHost);

    // Run bar
    var runBar = document.createElement('div');
    runBar.className = 'lc-run-bar';
    var runBtn = document.createElement('button');
    runBtn.type = 'button';
    runBtn.className = 'lc-run-btn';
    runBtn.title = 'Run this snippet with its current data-lib dependencies';

    var outWrap = document.createElement('div');
    outWrap.className = 'lc-run-output-wrap';
    var outputEl = document.createElement('pre');
    outputEl.className = 'output';
    var extraEl = document.createElement('div');
    outWrap.appendChild(outputEl);
    outWrap.appendChild(extraEl);

    runBtn.addEventListener('click', function () {
      runLiveSnippet(block, runBtn, outputEl, extraEl);
    });

    runBar.appendChild(runBtn);
    runBar.appendChild(outWrap);
    cell.appendChild(runBar);
    cell.appendChild(solPanel);

    updateLiveKindBadge(cell, block);

    // Mount CodeMirror after attaching to DOM? We'll initialize right away and refresh once attached
    var cm = CodeMirror(cmHost, {
      value: block.code || '',
      mode: cmModeFor(block.mode || CFG.language),
      tabMode: 'indent',
      lineNumbers: true,
      extraKeys: { Tab: false, 'Shift-Tab': false },
    });
    cm.on('change', function () {
      block.code = cm.getValue();
      block.dirty = true;
      markDocChanged();
    });
    liveEditors[block.uid] = cm;

    if (block.exo) {
      ensureSolEditor();
    }

    return cell;
  }

  function renderScriptCell(block) {
    var cell = document.createElement('div');
    cell.className = 'lc-cell lc-cell-script';
    cell.setAttribute('data-uid', block.uid);

    var bar = document.createElement('div');
    bar.className = 'lc-cell-bar';

    var left = document.createElement('div');
    left.className = 'lc-cell-bar-left';
    var kind = document.createElement('span');
    kind.className = 'lc-cell-kind kind-script';
    kind.textContent = 'SCRIPT';
    left.appendChild(kind);

    var fnNames = [];
    var re = /function\s+([a-zA-Z0-9_$]+)/g;
    var m;
    while ((m = re.exec(block.code || '')) !== null) fnNames.push(m[1]);
    var label = document.createElement('span');
    label.style.color = '#555';
    label.textContent = fnNames.length ? ('defines ' + fnNames.join(', ')) : 'inline <script> block';
    left.appendChild(label);

    var right = document.createElement('div');
    right.className = 'lc-cell-bar-right';

    var toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'lc-btn lc-btn-sm';
    toggleBtn.textContent = 'Edit JS';

    var upBtn = document.createElement('button');
    upBtn.type = 'button';
    upBtn.className = 'lc-btn lc-btn-sm';
    upBtn.innerHTML = '&uarr;';
    upBtn.addEventListener('click', function () { moveBlock(block.uid, -1); });

    var downBtn = document.createElement('button');
    downBtn.type = 'button';
    downBtn.className = 'lc-btn lc-btn-sm';
    downBtn.innerHTML = '&darr;';
    downBtn.addEventListener('click', function () { moveBlock(block.uid, 1); });

    var delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'lc-btn lc-btn-sm lc-btn-danger';
    delBtn.innerHTML = '&times;';
    delBtn.addEventListener('click', function () { deleteBlock(block.uid); });

    right.appendChild(toggleBtn);
    right.appendChild(upBtn);
    right.appendChild(downBtn);
    right.appendChild(delBtn);

    bar.appendChild(left);
    bar.appendChild(right);
    cell.appendChild(bar);

    var bodyHost = document.createElement('div');
    bodyHost.style.display = 'none';
    cell.appendChild(bodyHost);

    var open = false;
    toggleBtn.addEventListener('click', function () {
      open = !open;
      bodyHost.style.display = open ? '' : 'none';
      toggleBtn.textContent = open ? 'Collapse' : 'Edit JS';
      if (open && !scriptEditors[block.uid]) {
        var scm = CodeMirror(bodyHost, {
          value: block.code || '',
          mode: 'javascript',
          lineNumbers: true,
        });
        scm.on('change', function () {
          block.code = scm.getValue();
          block.dirty = true;
          markDocChanged();
        });
        scriptEditors[block.uid] = scm;
      } else if (open && scriptEditors[block.uid]) {
        scriptEditors[block.uid].refresh();
      }
      if (!open) {
        loadScriptHooksFromDoc();
      }
    });

    return cell;
  }

  function renderAllCells() {
    liveEditors = {};
    solEditors = {};
    proseEditors = {};
    scriptEditors = {};

    var container = document.getElementById('lc-cells-container');
    container.innerHTML = '';

    var isEmpty = doc.blocks.length === 0;
    container.appendChild(createInsertBar(0, isEmpty));

    for (var i = 0; i < doc.blocks.length; i++) {
      var b = doc.blocks[i];
      var el;
      if (b.type === 'live') el = renderLiveCell(b);
      else if (b.type === 'script') el = renderScriptCell(b);
      else el = renderProseCell(b);
      container.appendChild(el);
      container.appendChild(createInsertBar(i + 1, i === doc.blocks.length - 1));
    }

    refreshAllDepControls();
    updateValidationBanner();

    // Refresh CodeMirrors now that they're in DOM
    setTimeout(function () {
      for (var k in liveEditors) {
        if (liveEditors.hasOwnProperty(k)) liveEditors[k].refresh();
      }
      for (var sk in solEditors) {
        if (solEditors.hasOwnProperty(sk)) solEditors[sk].refresh();
      }
    }, 0);

    typesetMath(container);
  }

  function renderEnvelopeHeader() {
    var titleInput = document.getElementById('lc-title-input');
    titleInput.value = doc.envelope.title || '';

    var middleText = (doc.envelope.middle || '').trim();
    var hint = document.getElementById('lc-envelope-hint');
    hint.textContent = middleText ? 'custom blocks present' : 'head_extra / body_top_extra';

    if (envelopeEditor) {
      envelopeEditor.setValue(doc.envelope.middle || '');
    }
  }

  function loadSourceIntoDoc(src) {
    doc = Core.parseDocument(src);
    loadScriptHooksFromDoc();
    renderEnvelopeHeader();
    renderAllCells();
    updateStatusBadges();
  }

  // Preview mode: full /learn/ rendering of the current serialized document
  function renderPreviewPane() {
    previewEditors = {};
    var titleEl = document.getElementById('lc-preview-title');
    var bodyEl = document.getElementById('lc-preview-body');

    titleEl.innerHTML = doc.envelope.hasTitleBlock ? (doc.envelope.title || '') : (CFG.user + '/' + CFG.repo);

    // Include any <style> tags from envelope middle (e.g., minidot/run)
    var extraStyles = '';
    var middleStr = doc.envelope.middle || '';
    var styleMatches = middleStr.match(/<style[\s\S]*?<\/style>/gi);
    if (styleMatches) extraStyles = styleMatches.join('\n');

    var contentHtml = Core.serializeContent(doc);
    // Strip inline <script> tags before injecting innerHTML (we run livecode hooks safely)
    var cleanHtml = contentHtml.replace(/<script[\s\S]*?<\/script>/gi, '');
    bodyEl.innerHTML = extraStyles + cleanHtml;

    loadScriptHooksFromDoc();

    // Initialize .live blocks identically to base_livecode.html
    $(bodyEl).find('.live').each(function (idx) {
      var $el = $(this);
      var id = $el.attr('id') || ('pv-' + idx);
      var libs = $el.attr('data-lib');
      var mode = $el.attr('data-mode');
      var code = $el.text();
      var editorId = 'pv-editor-' + id + '-' + idx;
      var codeId = 'pv-code-' + id + '-' + idx;
      var checkId = 'pv-check-' + id + '-' + idx;
      var outputId = 'pv-output-' + id + '-' + idx;
      var extra = '';
      if (typeof window.livecode_html_extra === 'function') {
        extra = window.livecode_html_extra(id);
      }
      $el.empty();
      var edWrap = document.createElement('div');
      edWrap.id = editorId;
      var ta = document.createElement('textarea');
      ta.id = codeId;
      ta.value = code;
      edWrap.appendChild(ta);

      var runRow = document.createElement('div');
      runRow.innerHTML = '<i id="' + checkId + '" class="fa fa-play-circle-o icon"></i> <pre class="output" id="' + outputId + '"></pre>' + extra;
      $el.append(edWrap).append(runRow);

      var cm = CodeMirror.fromTextArea(ta, {
        mode: cmModeFor(mode || CFG.language),
        tabMode: 'indent',
        lineNumbers: true,
        extraKeys: { Tab: false, 'Shift-Tab': false },
      });
      previewEditors[id] = cm;

      $('#' + checkId).on('click', function () {
        var $btn = $(this);
        $btn.addClass('running');
        var libTxt = libs ? $.map(libs.trim().split(/\s+/), function (libId) {
          return previewEditors[libId] ? previewEditors[libId].getValue() : '';
        }).join('\n') : '';
        var appTxt = cm.getValue();
        $.post('/api/run/' + CFG.user + '/' + CFG.repo + window.location.search, {
          pre: libTxt,
          main: appTxt,
          post: '',
        }).done(function (data) {
          if (typeof window.livecode_process_data === 'function') {
            try { data = window.livecode_process_data(id, data); } catch (e) {}
          }
          $('#' + outputId).text(data).trigger('contentchanged');
          $btn.removeClass('running');
        }).fail(function (xhr) {
          $('#' + outputId).text('Run failed (' + xhr.status + '): ' + (xhr.responseText || xhr.statusText));
          $btn.removeClass('running');
        });
      });

      if ($el.hasClass('exo')) {
        var solEl = bodyEl.querySelector('#sol-' + id);
        var exoEl = bodyEl.querySelector('#exo-' + id);
        if (exoEl && solEl) {
          var solBtn = document.createElement('i');
          solBtn.className = 'fa fa-check-circle-o icon';
          solBtn.title = 'Fill in solution';
          solBtn.addEventListener('click', function () {
            cm.setValue(solEl.textContent);
          });
          exoEl.insertBefore(document.createTextNode(' '), exoEl.firstChild);
          exoEl.insertBefore(solBtn, exoEl.firstChild);
        }
      }

      if ($el.hasClass('norun')) {
        $('#' + checkId).addClass('hidden');
      }
    });

    typesetMath(bodyEl);
  }

  function renderRawPane() {
    var src = Core.serializeDocument(doc);
    var host = document.getElementById('lc-raw-cm-host');
    if (!rawEditor) {
      rawEditor = CodeMirror(host, {
        value: src,
        mode: 'htmlmixed',
        lineNumbers: true,
        lineWrapping: true,
      });
      rawEditor.on('change', function () {
        rawEditorDirty = true;
        updateStatusBadges();
        scheduleDraftSave();
      });
    } else {
      rawEditor.setValue(src);
    }
    rawEditorDirty = false;
    setTimeout(function () { rawEditor.refresh(); }, 10);
  }

  function applyRawEditsIfDirty() {
    if (rawEditor && rawEditorDirty) {
      var rawSrc = rawEditor.getValue();
      rawEditorDirty = false;
      loadSourceIntoDoc(rawSrc);
    }
  }

  function renderDiffPane() {
    var cur = getCurrentSource();
    var diff = Core.unifiedDiff(originalSource, cur, CFG.file_path);
    var statsEl = document.getElementById('lc-diff-stats');
    var emptyEl = document.getElementById('lc-diff-empty');
    var hostEl = document.getElementById('lc-diff-cm-host');

    statsEl.innerHTML = '<span class="lc-stat-add">+' + diff.additions + '</span> <span class="lc-stat-del">-' + diff.deletions + '</span>';

    if (!diff.patch) {
      emptyEl.style.display = '';
      hostEl.style.display = 'none';
      return;
    }

    emptyEl.style.display = 'none';
    hostEl.style.display = '';
    if (!diffEditor) {
      diffEditor = CodeMirror(hostEl, {
        value: diff.patch,
        mode: 'diff',
        lineNumbers: true,
        readOnly: true,
      });
    } else {
      diffEditor.setValue(diff.patch);
    }
    setTimeout(function () { diffEditor.refresh(); }, 10);
  }

  function switchView(nextView) {
    if (currentView === 'raw' && nextView !== 'raw') {
      applyRawEditsIfDirty();
    }
    currentView = nextView;

    var tabs = document.querySelectorAll('.lc-tab');
    for (var i = 0; i < tabs.length; i++) {
      tabs[i].classList.toggle('active', tabs[i].getAttribute('data-view') === nextView);
    }
    var panes = document.querySelectorAll('.lc-view-pane');
    for (var j = 0; j < panes.length; j++) {
      panes[j].classList.toggle('active', panes[j].id === 'lc-pane-' + nextView);
    }

    if (nextView === 'edit') {
      setTimeout(function () {
        for (var k in liveEditors) if (liveEditors.hasOwnProperty(k)) liveEditors[k].refresh();
        for (var sk in solEditors) if (solEditors.hasOwnProperty(sk)) solEditors[sk].refresh();
        for (var pk in proseEditors) if (proseEditors.hasOwnProperty(pk)) proseEditors[pk].cm.refresh();
      }, 10);
    } else if (nextView === 'preview') {
      renderPreviewPane();
    } else if (nextView === 'raw') {
      renderRawPane();
    } else if (nextView === 'diff') {
      renderDiffPane();
    }
  }

  function saveLocalToDisk() {
    if (!CFG.can_save_local || !CFG.local_save_url) return;
    if (currentView === 'raw') applyRawEditsIfDirty();
    var content = Core.serializeDocument(doc);
    var btn = document.getElementById('lc-btn-save-local');
    if (btn) btn.disabled = true;

    $.ajax({
      url: CFG.local_save_url,
      method: 'POST',
      contentType: 'application/json; charset=utf-8',
      data: JSON.stringify({ content: content }),
    }).done(function (resp) {
      originalSource = content;
      isNewPage = false;
      try { window.localStorage.removeItem(DRAFT_KEY); } catch (e) {}
      document.getElementById('lc-draft-banner').style.display = 'none';
      // Re-parse so all raw baselines match saved disk state
      loadSourceIntoDoc(content);
      if (currentView === 'diff') renderDiffPane();
      var kb = ((resp.bytes || content.length) / 1024).toFixed(1);
      showToast('Saved ' + (resp.rel_path || CFG.file_path) + ' (' + kb + ' KB)', 'success');
    }).fail(function (xhr) {
      showToast('Local save failed: ' + (xhr.responseText || xhr.statusText), 'error');
    }).always(function () {
      if (btn) btn.disabled = false;
    });
  }

  // Wire up top-level UI events
  function initUI() {
    // Preserve query string (e.g. ?img=java8) on Learn link
    var learnLink = document.getElementById('lc-learn-link');
    if (learnLink && window.location.search) {
      learnLink.href = CFG.learn_url + window.location.search;
    }

    // View tabs
    var tabs = document.querySelectorAll('.lc-tab');
    for (var i = 0; i < tabs.length; i++) {
      tabs[i].addEventListener('click', function () {
        switchView(this.getAttribute('data-view'));
      });
    }

    // Title input
    var titleInput = document.getElementById('lc-title-input');
    titleInput.addEventListener('input', function () {
      doc.envelope.title = titleInput.value;
      doc.envelope.titleDirty = (doc.envelope.title !== doc.envelope.originalTitle);
      markDocChanged();
    });

    // Envelope drawer
    var envBtn = document.getElementById('lc-btn-envelope');
    var envDrawer = document.getElementById('lc-envelope-drawer');
    envBtn.addEventListener('click', function () {
      var visible = envDrawer.style.display !== 'none';
      envDrawer.style.display = visible ? 'none' : '';
      if (!visible) {
        if (!envelopeEditor) {
          envelopeEditor = CodeMirror(document.getElementById('lc-envelope-cm-host'), {
            value: doc.envelope.middle || '',
            mode: 'htmlmixed',
            lineNumbers: true,
            lineWrapping: true,
          });
          envelopeEditor.on('change', function () {
            doc.envelope.middle = envelopeEditor.getValue();
            doc.envelope.middleDirty = (doc.envelope.middle !== doc.envelope.originalMiddle);
            markDocChanged();
          });
        } else {
          envelopeEditor.refresh();
        }
      }
    });

    // Raw Apply button
    document.getElementById('lc-btn-raw-apply').addEventListener('click', function () {
      switchView('edit');
    });

    // Save Local
    var saveLocalBtn = document.getElementById('lc-btn-save-local');
    if (saveLocalBtn) {
      saveLocalBtn.addEventListener('click', saveLocalToDisk);
    }

    // Copy HTML
    document.getElementById('lc-btn-copy').addEventListener('click', function () {
      var src = getCurrentSource();
      copyToClipboard(src).then(function () {
        showToast('Copied ' + CFG.file_path + ' to clipboard!', 'success');
      });
    });

    // Download HTML
    document.getElementById('lc-btn-download').addEventListener('click', function () {
      var src = getCurrentSource();
      var blob = new Blob([src], { type: 'text/html;charset=utf-8' });
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url;
      a.download = 'index.html';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      showToast('Downloaded index.html', 'success');
    });

    // Edit on GitHub (copy to clipboard + open GitHub edit/new page)
    document.getElementById('lc-btn-github').addEventListener('click', function () {
      var src = getCurrentSource();
      copyToClipboard(src).then(function () {
        window.open(CFG.github_edit_url, '_blank', 'noopener');
        showToast('Copied index.html to clipboard — paste on GitHub & propose changes to open a PR!', 'success');
      });
    });

    // Copy unified patch
    document.getElementById('lc-btn-copy-patch').addEventListener('click', function () {
      var diff = Core.unifiedDiff(originalSource, getCurrentSource(), CFG.file_path);
      if (!diff.patch) {
        showToast('No changes to copy as patch.');
        return;
      }
      copyToClipboard(diff.patch).then(function () {
        showToast('Copied unified .patch to clipboard!', 'success');
      });
    });

    // Reset button
    document.getElementById('lc-btn-reset').addEventListener('click', function () {
      if (hasUnsavedChanges() && !window.confirm('Discard all unsaved edits and restore the original file?')) {
        return;
      }
      try { window.localStorage.removeItem(DRAFT_KEY); } catch (e) {}
      document.getElementById('lc-draft-banner').style.display = 'none';
      rawEditorDirty = false;
      loadSourceIntoDoc(originalSource);
      if (currentView === 'raw') renderRawPane();
      else if (currentView === 'diff') renderDiffPane();
      else if (currentView === 'preview') renderPreviewPane();
      showToast('Reverted to original source.');
    });

    // Discard restored draft button
    document.getElementById('lc-btn-discard-draft').addEventListener('click', function () {
      try { window.localStorage.removeItem(DRAFT_KEY); } catch (e) {}
      document.getElementById('lc-draft-banner').style.display = 'none';
      loadSourceIntoDoc(originalSource);
      showToast('Discarded saved browser draft.');
    });

    // New Subpage modal
    var modal = document.getElementById('lc-subpage-modal');
    var subInput = document.getElementById('lc-subpage-input');
    document.getElementById('lc-btn-new-subpage').addEventListener('click', function () {
      subInput.value = CFG.subdir || '';
      modal.classList.add('open');
      setTimeout(function () { subInput.focus(); subInput.select(); }, 10);
    });
    document.getElementById('lc-subpage-cancel').addEventListener('click', function () {
      modal.classList.remove('open');
    });
    modal.addEventListener('click', function (e) {
      if (e.target === modal) modal.classList.remove('open');
    });
    function goSubpage() {
      var val = subInput.value.trim().replace(/^\/+|\/+$/g, '');
      if (val.indexOf('..') !== -1 || val.indexOf('\\') !== -1) {
        showToast('Invalid subpath.', 'error');
        return;
      }
      var targetUrl = '/edit/' + CFG.user + '/' + CFG.repo + (val ? '/' + val : '') + window.location.search;
      window.location.href = targetUrl;
    }
    document.getElementById('lc-subpage-go').addEventListener('click', goSubpage);
    subInput.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') goSubpage();
      if (e.key === 'Escape') modal.classList.remove('open');
    });

    // Keyboard shortcut: Ctrl/Cmd+S
    document.addEventListener('keydown', function (e) {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        if (CFG.can_save_local) {
          saveLocalToDisk();
        } else {
          copyToClipboard(getCurrentSource()).then(function () {
            showToast('Copied index.html to clipboard!', 'success');
          });
        }
      }
    });

    // Warn before leaving with unsaved changes
    window.addEventListener('beforeunload', function (e) {
      if (hasUnsavedChanges()) {
        e.preventDefault();
        e.returnValue = '';
      }
    });
  }

  // Boot
  $(function () {
    initUI();

    // Check for localStorage draft
    var initialSource = originalSource;
    try {
      var saved = window.localStorage.getItem(DRAFT_KEY);
      if (saved) {
        var parsed = JSON.parse(saved);
        if (parsed && typeof parsed.source === 'string' && parsed.source !== originalSource) {
          initialSource = parsed.source;
          var when = parsed.savedAt ? new Date(parsed.savedAt).toLocaleString() : 'earlier';
          document.getElementById('lc-draft-banner-text').textContent =
            'Restored unsaved browser draft from ' + when + '.';
          document.getElementById('lc-draft-banner').style.display = '';
        }
      }
    } catch (e) {}

    loadSourceIntoDoc(initialSource);
  });
})();
