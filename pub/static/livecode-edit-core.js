(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.LivecodeEditCore = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var _uidCounter = 1;
  function nextUid() {
    return 'blk-' + (_uidCounter++);
  }

  function decodeHtmlEntities(str) {
    return str
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&#x27;/gi, "'")
      .replace(/&amp;/g, '&');
  }

  function encodeLiveCode(str, encodeGt) {
    var out = str.replace(/&/g, '&amp;').replace(/</g, '&lt;');
    if (encodeGt) {
      out = out.replace(/>/g, '&gt;');
    }
    return out;
  }

  function escapeAttr(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/"/g, '&quot;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  // Parse attributes from the inside of an opening HTML tag (after tag name, before >)
  function parseTagAttributes(attrStr) {
    var attrs = [];
    var map = {};
    var i = 0;
    var n = attrStr.length;
    while (i < n) {
      while (i < n && /\s/.test(attrStr[i])) i++;
      if (i >= n || attrStr[i] === '/') break;
      var nameStart = i;
      while (i < n && !/[\s=\/>]/.test(attrStr[i])) i++;
      var name = attrStr.slice(nameStart, i);
      if (!name) {
        i++;
        continue;
      }
      var lower = name.toLowerCase();
      while (i < n && /\s/.test(attrStr[i])) i++;
      var val = '';
      var hasVal = false;
      if (i < n && attrStr[i] === '=') {
        hasVal = true;
        i++;
        while (i < n && /\s/.test(attrStr[i])) i++;
        if (i < n && (attrStr[i] === '"' || attrStr[i] === "'")) {
          var quote = attrStr[i++];
          var valStart = i;
          while (i < n && attrStr[i] !== quote) i++;
          val = attrStr.slice(valStart, i);
          if (i < n && attrStr[i] === quote) i++;
        } else {
          var uStart = i;
          while (i < n && !/[\s>]/.test(attrStr[i])) i++;
          val = attrStr.slice(uStart, i);
        }
      }
      var decoded = hasVal ? decodeHtmlEntities(val) : '';
      attrs.push({ name: name, lower: lower, value: decoded, hasValue: hasVal });
      if (!(lower in map)) {
        map[lower] = decoded;
      }
    }
    return { list: attrs, map: map };
  }

  // Find end index (exclusive) of an HTML tag starting at `<` at `pos`, respecting quotes
  function findTagEnd(str, pos) {
    var i = pos + 1;
    var n = str.length;
    var quote = null;
    while (i < n) {
      var ch = str[i];
      if (quote) {
        if (ch === quote) quote = null;
      } else {
        if (ch === '"' || ch === "'") {
          quote = ch;
        } else if (ch === '>') {
          return i + 1;
        }
      }
      i++;
    }
    return -1;
  }

  // Extract a Jinja block by name (handles nested {% block %}...{% endblock %})
  function findJinjaBlock(source, blockName) {
    var openRe = new RegExp('\\{%-?\\s*block\\s+' + blockName + '\\s*-?%\\}', 'g');
    var openMatch = openRe.exec(source);
    if (!openMatch) return null;

    var openStart = openMatch.index;
    var openEnd = openStart + openMatch[0].length;
    var tagRe = /\{%-?\s*(block\b[^%]*|endblock\b[^%]*)-?%\}/g;
    tagRe.lastIndex = openEnd;
    var depth = 1;
    var m;
    while ((m = tagRe.exec(source)) !== null) {
      if (/^block\b/.test(m[1])) {
        depth++;
      } else if (/^endblock\b/.test(m[1])) {
        depth--;
        if (depth === 0) {
          return {
            openStart: openStart,
            openEnd: openEnd,
            openTag: openMatch[0],
            closeStart: m.index,
            closeEnd: m.index + m[0].length,
            closeTag: m[0],
            inner: source.slice(openEnd, m.index),
          };
        }
      }
    }
    return null;
  }

  function hasClass(classStr, token) {
    if (!classStr) return false;
    var parts = classStr.trim().split(/\s+/);
    for (var i = 0; i < parts.length; i++) {
      if (parts[i] === token) return true;
    }
    return false;
  }

  // Find matching closing </div> starting after opening <div ...> at `afterOpen`
  function findMatchingDivClose(str, afterOpen) {
    var i = afterOpen;
    var n = str.length;
    var depth = 1;
    while (i < n) {
      var lt = str.indexOf('<', i);
      if (lt === -1) return -1;
      if (str.slice(lt, lt + 4) === '<!--') {
        var cEnd = str.indexOf('-->', lt + 4);
        i = cEnd === -1 ? n : cEnd + 3;
        continue;
      }
      var closeMatch = /^<\/div\s*>/i.exec(str.slice(lt));
      if (closeMatch) {
        depth--;
        if (depth === 0) {
          return { closeStart: lt, closeEnd: lt + closeMatch[0].length };
        }
        i = lt + closeMatch[0].length;
        continue;
      }
      var openMatch = /^<div(?:\s|>|\/)/i.exec(str.slice(lt));
      if (openMatch) {
        var tEnd = findTagEnd(str, lt);
        if (tEnd !== -1) {
          var selfClosing = /\/\s*>$/.test(str.slice(lt, tEnd));
          if (!selfClosing) depth++;
          i = tEnd;
          continue;
        }
      }
      i = lt + 1;
    }
    return -1;
  }

  function parseLiveBlock(raw, openTagLen, closeTagLen, attrs) {
    var innerRaw = raw.slice(openTagLen, raw.length - closeTagLen);
    var leadingNewline = innerRaw.length > 0 && innerRaw[0] === '\n';
    var trimmedLead = leadingNewline ? innerRaw.slice(1) : innerRaw;
    var trailingNewline = trimmedLead.length > 0 && trimmedLead[trimmedLead.length - 1] === '\n';
    var codeEncoded = trailingNewline ? trimmedLead.slice(0, -1) : trimmedLead;
    var hadEncodedGt = /&gt;/i.test(innerRaw);

    var classTokens = (attrs.map['class'] || '').trim().split(/\s+/).filter(Boolean);
    var extraClasses = [];
    var norun = false;
    var hidden = false;
    var exo = false;
    for (var i = 0; i < classTokens.length; i++) {
      var c = classTokens[i];
      if (c === 'live') continue;
      else if (c === 'norun') norun = true;
      else if (c === 'hidden') hidden = true;
      else if (c === 'exo') exo = true;
      else extraClasses.push(c);
    }

    var extraAttrs = [];
    for (var j = 0; j < attrs.list.length; j++) {
      var a = attrs.list[j];
      if (a.lower === 'class' || a.lower === 'id' || a.lower === 'data-lib' || a.lower === 'data-mode') {
        continue;
      }
      extraAttrs.push({ name: a.name, value: a.value, hasValue: a.hasValue });
    }

    var dataLibRaw = attrs.map['data-lib'];
    var libs = dataLibRaw ? dataLibRaw.trim().split(/\s+/).filter(Boolean) : [];

    return {
      uid: nextUid(),
      type: 'live',
      gapBefore: '',
      raw: raw,
      dirty: false,
      id: attrs.map['id'] || '',
      libs: libs,
      hasDataLibAttr: 'data-lib' in attrs.map,
      mode: attrs.map['data-mode'] || '',
      norun: norun,
      hidden: hidden,
      exo: exo,
      extraClasses: extraClasses,
      extraAttrs: extraAttrs,
      code: decodeHtmlEntities(codeEncoded),
      leadingNewline: leadingNewline,
      trailingNewline: trailingNewline,
      hadEncodedGt: hadEncodedGt,
      solution: null,
    };
  }

  function parseSolBlock(raw, openTagLen, closeTagLen, attrs) {
    var innerRaw = raw.slice(openTagLen, raw.length - closeTagLen);
    var leadingNewline = innerRaw.length > 0 && innerRaw[0] === '\n';
    var trimmedLead = leadingNewline ? innerRaw.slice(1) : innerRaw;
    var trailingNewline = trimmedLead.length > 0 && trimmedLead[trimmedLead.length - 1] === '\n';
    var codeEncoded = trailingNewline ? trimmedLead.slice(0, -1) : trimmedLead;
    return {
      id: attrs.map['id'] || '',
      gapBefore: '',
      raw: raw,
      dirty: false,
      code: decodeHtmlEntities(codeEncoded),
      leadingNewline: leadingNewline,
      trailingNewline: trailingNewline,
      hadEncodedGt: /&gt;/i.test(innerRaw),
    };
  }

  // Split a prose slice before top-level h1/h2/h3/h4 headings (only when outside nested containers)
  function splitProseAtTopHeadings(slice) {
    var segments = [];
    var containerDepth = 0;
    var segStart = 0;
    var i = 0;
    var n = slice.length;
    var containerRe = /^(div|section|article|table|ul|ol|blockquote|aside|figure|pre|form|details)$/i;

    while (i < n) {
      var lt = slice.indexOf('<', i);
      if (lt === -1) break;
      if (slice.slice(lt, lt + 4) === '<!--') {
        var cEnd = slice.indexOf('-->', lt + 4);
        i = cEnd === -1 ? n : cEnd + 3;
        continue;
      }
      var tagEnd = findTagEnd(slice, lt);
      if (tagEnd === -1) break;
      var tagStr = slice.slice(lt, tagEnd);
      var m = /^<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)/.exec(tagStr);
      if (m) {
        var isClose = m[1] === '/';
        var tagName = m[2].toLowerCase();
        var selfClosing = /\/\s*>$/.test(tagStr);
        if (!isClose && containerDepth === 0 && /^h[1-4]$/.test(tagName)) {
          // Only split if there is non-whitespace content before this heading
          var before = slice.slice(segStart, lt);
          if (before.trim().length > 0) {
            // Pull back trailing whitespace of `before` so it becomes gapBefore on the heading block
            var cut = lt;
            while (cut > segStart && /[ \t\r\n]/.test(slice[cut - 1])) {
              cut--;
            }
            if (cut > segStart) {
              segments.push(slice.slice(segStart, cut));
              segStart = cut;
            }
          }
        } else if (containerRe.test(tagName) && !selfClosing) {
          if (isClose) {
            if (containerDepth > 0) containerDepth--;
          } else {
            containerDepth++;
          }
        }
      }
      i = tagEnd;
    }

    if (segStart < n) {
      segments.push(slice.slice(segStart));
    }
    return segments;
  }

  function pushProseSlice(blocks, rawSlice, pendingGap) {
    if (!rawSlice) return pendingGap;
    var combined = pendingGap + rawSlice;
    if (!combined.trim()) {
      return combined;
    }
    var segments = splitProseAtTopHeadings(combined);
    var trailingGap = '';
    for (var s = 0; s < segments.length; s++) {
      var seg = segments[s];
      if (!seg.trim()) {
        trailingGap += seg;
        continue;
      }
      var leadMatch = /^([ \t\r\n]*)/.exec(seg);
      var gap = trailingGap + (leadMatch ? leadMatch[1] : '');
      var bodyWithTrail = seg.slice(leadMatch ? leadMatch[1].length : 0);
      var trailMatch = /([ \t\r\n]*)$/.exec(bodyWithTrail);
      var trail = trailMatch ? trailMatch[1] : '';
      var body = trail ? bodyWithTrail.slice(0, -trail.length) : bodyWithTrail;
      blocks.push({
        uid: nextUid(),
        type: 'prose',
        gapBefore: gap,
        raw: body,
        html: body,
        dirty: false,
      });
      trailingGap = trail;
    }
    return trailingGap;
  }

  function parseContentBlocks(contentStr) {
    var blocks = [];
    var i = 0;
    var n = contentStr.length;
    var proseStart = 0;
    var pendingGap = '';

    while (i < n) {
      var lt = contentStr.indexOf('<', i);
      if (lt === -1) break;

      // Skip HTML comments
      if (contentStr.slice(lt, lt + 4) === '<!--') {
        var cEnd = contentStr.indexOf('-->', lt + 4);
        i = cEnd === -1 ? n : cEnd + 3;
        continue;
      }

      // Match <script ...>...</script>
      if (/^<script(?:\s|>)/i.test(contentStr.slice(lt))) {
        var sTagEnd = findTagEnd(contentStr, lt);
        if (sTagEnd !== -1) {
          var closeScriptRe = /<\/script\s*>/gi;
          closeScriptRe.lastIndex = sTagEnd;
          var sClose = closeScriptRe.exec(contentStr);
          if (sClose) {
            var sEnd = sClose.index + sClose[0].length;
            pendingGap = pushProseSlice(blocks, contentStr.slice(proseStart, lt), pendingGap);
            var scriptRaw = contentStr.slice(lt, sEnd);
            var openScriptTag = contentStr.slice(lt, sTagEnd);
            var closeScriptTag = sClose[0];
            var scriptCode = contentStr.slice(sTagEnd, sClose.index);
            blocks.push({
              uid: nextUid(),
              type: 'script',
              gapBefore: pendingGap,
              raw: scriptRaw,
              openTag: openScriptTag,
              closeTag: closeScriptTag,
              code: scriptCode,
              html: scriptRaw,
              dirty: false,
            });
            pendingGap = '';
            proseStart = sEnd;
            i = sEnd;
            continue;
          }
        }
      }

      // Match <div ... class="...live...">...</div>
      if (/^<div(?:\s|>)/i.test(contentStr.slice(lt))) {
        var dTagEnd = findTagEnd(contentStr, lt);
        if (dTagEnd !== -1) {
          var openTagStr = contentStr.slice(lt, dTagEnd);
          var attrStr = openTagStr.slice(4, openTagStr.length - 1);
          var attrs = parseTagAttributes(attrStr);
          if (hasClass(attrs.map['class'], 'live')) {
            var divClose = findMatchingDivClose(contentStr, dTagEnd);
            if (divClose !== -1) {
              pendingGap = pushProseSlice(blocks, contentStr.slice(proseStart, lt), pendingGap);
              var liveRaw = contentStr.slice(lt, divClose.closeEnd);
              var liveBlock = parseLiveBlock(
                liveRaw,
                dTagEnd - lt,
                divClose.closeEnd - divClose.closeStart,
                attrs
              );
              liveBlock.gapBefore = pendingGap;
              pendingGap = '';
              var nextPos = divClose.closeEnd;

              // Check for immediately following <div class="sol" id="sol-<id>">
              if (liveBlock.exo) {
                var wsEnd = nextPos;
                while (wsEnd < n && /\s/.test(contentStr[wsEnd])) wsEnd++;
                if (/^<div(?:\s|>)/i.test(contentStr.slice(wsEnd))) {
                  var solTagEnd = findTagEnd(contentStr, wsEnd);
                  if (solTagEnd !== -1) {
                    var solOpenStr = contentStr.slice(wsEnd, solTagEnd);
                    var solAttrs = parseTagAttributes(solOpenStr.slice(4, solOpenStr.length - 1));
                    if (hasClass(solAttrs.map['class'], 'sol')) {
                      var solClose = findMatchingDivClose(contentStr, solTagEnd);
                      if (solClose !== -1) {
                        var solRaw = contentStr.slice(wsEnd, solClose.closeEnd);
                        var solObj = parseSolBlock(
                          solRaw,
                          solTagEnd - wsEnd,
                          solClose.closeEnd - solClose.closeStart,
                          solAttrs
                        );
                        solObj.gapBefore = contentStr.slice(nextPos, wsEnd);
                        liveBlock.solution = solObj;
                        nextPos = solClose.closeEnd;
                      }
                    }
                  }
                }
              }

              blocks.push(liveBlock);
              proseStart = nextPos;
              i = nextPos;
              continue;
            }
          }
        }
      }

      i = lt + 1;
    }

    pendingGap = pushProseSlice(blocks, contentStr.slice(proseStart), pendingGap);
    return {
      blocks: blocks,
      trailingWs: pendingGap,
    };
  }

  function parseDocument(source) {
    var titleBlk = findJinjaBlock(source, 'title');
    var contentBlk = findJinjaBlock(source, 'content');

    var envelope;
    var contentStr;

    if (contentBlk) {
      var hasTitleBeforeContent = titleBlk && titleBlk.closeEnd <= contentBlk.openStart;
      if (hasTitleBeforeContent) {
        envelope = {
          hasEnvelope: true,
          hasTitleBlock: true,
          prefix: source.slice(0, titleBlk.openStart),
          titleOpen: titleBlk.openTag,
          title: titleBlk.inner,
          originalTitle: titleBlk.inner,
          titleDirty: false,
          titleClose: titleBlk.closeTag,
          middle: source.slice(titleBlk.closeEnd, contentBlk.openStart),
          originalMiddle: source.slice(titleBlk.closeEnd, contentBlk.openStart),
          middleDirty: false,
          contentOpen: contentBlk.openTag,
          contentClose: contentBlk.closeTag,
          suffix: source.slice(contentBlk.closeEnd),
        };
      } else {
        envelope = {
          hasEnvelope: true,
          hasTitleBlock: false,
          prefix: source.slice(0, contentBlk.openStart),
          titleOpen: '',
          title: '',
          originalTitle: '',
          titleDirty: false,
          titleClose: '',
          middle: '',
          originalMiddle: '',
          middleDirty: false,
          contentOpen: contentBlk.openTag,
          contentClose: contentBlk.closeTag,
          suffix: source.slice(contentBlk.closeEnd),
        };
      }
      contentStr = contentBlk.inner;
    } else {
      envelope = {
        hasEnvelope: false,
        hasTitleBlock: false,
        prefix: '',
        titleOpen: '',
        title: '',
        originalTitle: '',
        titleDirty: false,
        titleClose: '',
        middle: '',
        originalMiddle: '',
        middleDirty: false,
        contentOpen: '',
        contentClose: '',
        suffix: '',
      };
      contentStr = source;
    }

    var parsed = parseContentBlocks(contentStr);
    return {
      envelope: envelope,
      blocks: parsed.blocks,
      trailingWs: parsed.trailingWs,
    };
  }

  function serializeLiveBlock(block) {
    var classes = ['live'];
    if (block.norun) classes.push('norun');
    if (block.hidden) classes.push('hidden');
    if (block.exo) classes.push('exo');
    if (block.extraClasses && block.extraClasses.length) {
      for (var i = 0; i < block.extraClasses.length; i++) {
        classes.push(block.extraClasses[i]);
      }
    }

    var parts = ['class="' + escapeAttr(classes.join(' ')) + '"'];
    if (block.id) {
      parts.push('id="' + escapeAttr(block.id) + '"');
    }
    if ((block.libs && block.libs.length) || block.hasDataLibAttr) {
      if (block.libs && block.libs.length) {
        parts.push('data-lib="' + escapeAttr(block.libs.join(' ')) + '"');
      } else if (block.hasDataLibAttr) {
        parts.push('data-lib=""');
      }
    }
    if (block.mode) {
      parts.push('data-mode="' + escapeAttr(block.mode) + '"');
    }
    if (block.extraAttrs && block.extraAttrs.length) {
      for (var j = 0; j < block.extraAttrs.length; j++) {
        var a = block.extraAttrs[j];
        if (a.hasValue) {
          parts.push(a.name + '="' + escapeAttr(a.value) + '"');
        } else {
          parts.push(a.name);
        }
      }
    }

    var encoded = encodeLiveCode(block.code || '', block.hadEncodedGt);
    var lead = block.leadingNewline !== false ? '\n' : '';
    var trail = block.trailingNewline !== false ? '\n' : '';
    // Avoid double blank line if code is empty
    if (!encoded && lead === '\n' && trail === '\n') {
      trail = '';
    }
    return '<div ' + parts.join(' ') + '>' + lead + encoded + trail + '</div>';
  }

  function serializeSolBlock(sol, liveId) {
    var solId = sol.id || ('sol-' + (liveId || 'ex'));
    var encoded = encodeLiveCode(sol.code || '', sol.hadEncodedGt);
    var lead = sol.leadingNewline !== false ? '\n' : '';
    var trail = sol.trailingNewline !== false ? '\n' : '';
    if (!encoded && lead === '\n' && trail === '\n') {
      trail = '';
    }
    return '<div class="sol" id="' + escapeAttr(solId) + '">' + lead + encoded + trail + '</div>';
  }

  function serializeBlock(block) {
    if (block.type === 'live') {
      var liveStr = block.dirty ? serializeLiveBlock(block) : block.raw;
      var solStr = '';
      if (block.exo && block.solution) {
        var solGap = block.solution.gapBefore !== undefined ? block.solution.gapBefore : '\n';
        solStr = solGap + (block.solution.dirty ? serializeSolBlock(block.solution, block.id) : block.solution.raw);
      }
      return liveStr + solStr;
    }
    if (block.type === 'script') {
      if (!block.dirty) return block.raw;
      if (block.openTag && block.closeTag) {
        return block.openTag + block.code + block.closeTag;
      }
      return block.html || '';
    }
    // prose
    return block.dirty ? (block.html || '') : block.raw;
  }

  function serializeContent(doc) {
    var out = '';
    for (var i = 0; i < doc.blocks.length; i++) {
      var b = doc.blocks[i];
      var gap = b.gapBefore !== undefined ? b.gapBefore : (i === 0 ? '\n' : '\n\n');
      out += gap + serializeBlock(b);
    }
    out += doc.trailingWs !== undefined ? doc.trailingWs : '\n';
    return out;
  }

  function serializeDocument(doc) {
    var env = doc.envelope;
    var content = serializeContent(doc);
    if (!env.hasEnvelope) {
      return content;
    }
    var head = env.prefix;
    if (env.hasTitleBlock) {
      head += env.titleOpen + (env.titleDirty ? env.title : env.originalTitle) + env.titleClose;
      head += env.middleDirty ? env.middle : env.originalMiddle;
    }
    return head + env.contentOpen + content + env.contentClose + env.suffix;
  }

  function validateDocument(doc) {
    var issues = [];
    var idCounts = {};
    var idSet = {};
    var liveBlocks = [];

    for (var i = 0; i < doc.blocks.length; i++) {
      var b = doc.blocks[i];
      if (b.type !== 'live') continue;
      liveBlocks.push(b);
      var id = (b.id || '').trim();
      if (!id) {
        issues.push({
          severity: 'error',
          uid: b.uid,
          message: 'A live code block is missing an id attribute.',
        });
      } else {
        idCounts[id] = (idCounts[id] || 0) + 1;
        idSet[id] = true;
      }
    }

    for (var j = 0; j < liveBlocks.length; j++) {
      var lb = liveBlocks[j];
      var lid = (lb.id || '').trim();
      if (lid && idCounts[lid] > 1) {
        issues.push({
          severity: 'error',
          uid: lb.uid,
          message: 'Duplicate live block id "' + lid + '".',
        });
      }
      if (lid && /\s/.test(lid)) {
        issues.push({
          severity: 'error',
          uid: lb.uid,
          message: 'Live block id "' + lid + '" cannot contain whitespace.',
        });
      }
      for (var k = 0; k < (lb.libs || []).length; k++) {
        var dep = lb.libs[k];
        if (!idSet[dep]) {
          issues.push({
            severity: 'warning',
            uid: lb.uid,
            dep: dep,
            message: 'Block "' + (lid || lb.uid) + '" references unknown data-lib "' + dep + '".',
          });
        } else if (dep === lid) {
          issues.push({
            severity: 'warning',
            uid: lb.uid,
            dep: dep,
            message: 'Block "' + lid + '" references itself in data-lib.',
          });
        }
      }
    }
    return issues;
  }

  function suggestNextLiveId(doc, prefix) {
    var base = prefix || 'ex';
    var used = {};
    for (var i = 0; i < doc.blocks.length; i++) {
      if (doc.blocks[i].type === 'live' && doc.blocks[i].id) {
        used[doc.blocks[i].id] = true;
      }
    }
    var n = 1;
    while (used[base + n]) n++;
    return base + n;
  }

  function createLiveBlock(opts) {
    opts = opts || {};
    return {
      uid: nextUid(),
      type: 'live',
      gapBefore: '\n\n',
      raw: '',
      dirty: true,
      id: opts.id || 'ex1',
      libs: opts.libs ? opts.libs.slice() : [],
      hasDataLibAttr: false,
      mode: opts.mode || '',
      norun: !!opts.norun,
      hidden: !!opts.hidden,
      exo: !!opts.exo,
      extraClasses: [],
      extraAttrs: [],
      code: opts.code || '',
      leadingNewline: true,
      trailingNewline: true,
      hadEncodedGt: false,
      solution: opts.exo ? {
        id: 'sol-' + (opts.id || 'ex1'),
        gapBefore: '\n',
        raw: '',
        dirty: true,
        code: '',
        leadingNewline: true,
        trailingNewline: true,
        hadEncodedGt: false,
      } : null,
    };
  }

  function createProseBlock(html) {
    var content = html !== undefined ? html : '<p>New paragraph.</p>';
    return {
      uid: nextUid(),
      type: 'prose',
      gapBefore: '\n\n',
      raw: content,
      html: content,
      dirty: true,
    };
  }

  // Myers O(ND) diff on line arrays for fast, minimal diffs even on 1,400-line files
  function diffLines(a, b) {
    var N = a.length;
    var M = b.length;
    var max = N + M;
    var offset = max;
    var v = new Int32Array(2 * max + 1);
    var trace = [];

    for (var d = 0; d <= max; d++) {
      trace.push(v.slice());
      for (var k = -d; k <= d; k += 2) {
        var x;
        if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) {
          x = v[offset + k + 1];
        } else {
          x = v[offset + k - 1] + 1;
        }
        var y = x - k;
        while (x < N && y < M && a[x] === b[y]) {
          x++;
          y++;
        }
        v[offset + k] = x;
        if (x >= N && y >= M) {
          // Backtrack
          var ops = [];
          var cx = N;
          var cy = M;
          for (var bd = d; bd > 0; bd--) {
            var prev = trace[bd];
            var bk = cx - cy;
            var prevK;
            if (bk === -bd || (bk !== bd && prev[offset + bk - 1] < prev[offset + bk + 1])) {
              prevK = bk + 1;
            } else {
              prevK = bk - 1;
            }
            var prevX = prev[offset + prevK];
            var prevY = prevX - prevK;
            while (cx > prevX && cy > prevY) {
              ops.push({ type: 'eq', line: a[cx - 1], oldLine: cx, newLine: cy });
              cx--;
              cy--;
            }
            if (cx === prevX) {
              ops.push({ type: 'add', line: b[cy - 1], newLine: cy });
              cy--;
            } else {
              ops.push({ type: 'del', line: a[cx - 1], oldLine: cx });
              cx--;
            }
          }
          while (cx > 0 && cy > 0) {
            ops.push({ type: 'eq', line: a[cx - 1], oldLine: cx, newLine: cy });
            cx--;
            cy--;
          }
          ops.reverse();
          return ops;
        }
      }
    }
    return [];
  }

  function splitLinesKeepEof(str) {
    if (!str) return [];
    var lines = str.split('\n');
    if (lines.length && lines[lines.length - 1] === '') {
      lines.pop();
    }
    return lines;
  }

  function unifiedDiff(oldStr, newStr, filePath, context) {
    context = context === undefined ? 3 : context;
    filePath = filePath || '.io.livecode.ch/_site/index.html';
    if (oldStr === newStr) {
      return { patch: '', additions: 0, deletions: 0, hunks: 0 };
    }
    var oldLines = splitLinesKeepEof(oldStr);
    var newLines = splitLinesKeepEof(newStr);
    var ops = diffLines(oldLines, newLines);

    var additions = 0;
    var deletions = 0;
    var changeIndices = [];
    for (var i = 0; i < ops.length; i++) {
      if (ops[i].type === 'add') {
        additions++;
        changeIndices.push(i);
      } else if (ops[i].type === 'del') {
        deletions++;
        changeIndices.push(i);
      }
    }
    if (!changeIndices.length) {
      // Only trailing newline differed
      return {
        patch: '--- a/' + filePath + '\n+++ b/' + filePath + '\n@@ -1,0 +1,0 @@\n\\ Trailing newline changed\n',
        additions: 0,
        deletions: 0,
        hunks: 1,
      };
    }

    // Group changes into hunks with context
    var hunks = [];
    var hStart = Math.max(0, changeIndices[0] - context);
    var hEnd = Math.min(ops.length - 1, changeIndices[0] + context);
    for (var c = 1; c < changeIndices.length; c++) {
      var nextStart = Math.max(0, changeIndices[c] - context);
      var nextEnd = Math.min(ops.length - 1, changeIndices[c] + context);
      if (nextStart <= hEnd + 1) {
        hEnd = nextEnd;
      } else {
        hunks.push([hStart, hEnd]);
        hStart = nextStart;
        hEnd = nextEnd;
      }
    }
    hunks.push([hStart, hEnd]);

    var out = ['--- a/' + filePath, '+++ b/' + filePath];
    for (var h = 0; h < hunks.length; h++) {
      var start = hunks[h][0];
      var end = hunks[h][1];
      var oldCount = 0;
      var newCount = 0;
      var oldStart = null;
      var newStart = null;
      var body = [];

      // Determine starting line numbers before this hunk
      var oCursor = 1;
      var nCursor = 1;
      for (var p = 0; p < start; p++) {
        if (ops[p].type === 'eq' || ops[p].type === 'del') oCursor++;
        if (ops[p].type === 'eq' || ops[p].type === 'add') nCursor++;
      }
      oldStart = oCursor;
      newStart = nCursor;

      for (var q = start; q <= end; q++) {
        var op = ops[q];
        if (op.type === 'eq') {
          body.push(' ' + op.line);
          oldCount++;
          newCount++;
        } else if (op.type === 'del') {
          body.push('-' + op.line);
          oldCount++;
        } else {
          body.push('+' + op.line);
          newCount++;
        }
      }
      if (oldCount === 0) oldStart = Math.max(0, oldStart - 1);
      if (newCount === 0) newStart = Math.max(0, newStart - 1);
      out.push('@@ -' + oldStart + ',' + oldCount + ' +' + newStart + ',' + newCount + ' @@');
      for (var b = 0; b < body.length; b++) out.push(body[b]);
    }

    return {
      patch: out.join('\n') + '\n',
      additions: additions,
      deletions: deletions,
      hunks: hunks.length,
    };
  }

  return {
    parseDocument: parseDocument,
    serializeDocument: serializeDocument,
    serializeContent: serializeContent,
    serializeBlock: serializeBlock,
    validateDocument: validateDocument,
    suggestNextLiveId: suggestNextLiveId,
    createLiveBlock: createLiveBlock,
    createProseBlock: createProseBlock,
    unifiedDiff: unifiedDiff,
    decodeHtmlEntities: decodeHtmlEntities,
    encodeLiveCode: encodeLiveCode,
  };
});
