'use strict';
/*
 * qr.js - zero-dependency local QR Code generator.
 *
 * Replaces third-party QR image services (e.g. api.qrserver.com): the
 * payload never leaves the browser / this machine.
 *
 *   Browser:  <script src="qr.js"></script>
 *             element.innerHTML = window.qrSvg('https://example.com/', 256);
 *   Node:     const { qrSvg, qrMatrix } = require('./qr.js');
 *
 * Encoding: byte mode over the UTF-8 bytes of the input, error-correction
 * level M, smallest fitting version 1..10 chosen automatically
 * (max. 213 UTF-8 bytes at version 10-M). Standard QR construction:
 * Reed-Solomon error correction over GF(256), block interleaving,
 * all 8 masks scored with the four penalty rules, format information
 * (BCH) and version information for versions >= 7.
 */
(function (global) {
  // ---- Tables for error-correction level M, versions 1..10 -------------
  // [ecCodewordsPerBlock, [[blocksInGroup1, dataCwPerBlock1],
  //                         [blocksInGroup2, dataCwPerBlock2]]]
  var ECC_TABLE_M = [
    null,
    [10, [[1, 16]]],            // 1-M:  16 data codewords
    [16, [[1, 28]]],            // 2-M:  28
    [26, [[1, 44]]],            // 3-M:  44
    [18, [[2, 32]]],            // 4-M:  64
    [24, [[2, 43]]],            // 5-M:  86
    [16, [[4, 27]]],            // 6-M: 108
    [18, [[4, 31]]],            // 7-M: 124
    [22, [[2, 38], [2, 39]]],   // 8-M: 154
    [22, [[3, 36], [2, 37]]],   // 9-M: 182
    [26, [[4, 43], [1, 44]]]    // 10-M: 216
  ];
  var ALIGNMENT_CENTERS = [
    null, [], [6, 18], [6, 22], [6, 26], [6, 30],
    [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]
  ];
  var REMAINDER_BITS = [0, 0, 7, 7, 7, 7, 7, 0, 0, 0, 0]; // by version
  var MAX_VERSION = 10;

  function dataCapacityBits(version) {
    var groups = ECC_TABLE_M[version][1], total = 0;
    for (var i = 0; i < groups.length; i++) total += groups[i][0] * groups[i][1];
    return total * 8;
  }
  // Byte-mode character-count field: 8 bits for versions 1..9, 16 for 10..26.
  function countBits(version) { return version <= 9 ? 8 : 16; }
  function maxBytes() {
    return Math.floor((dataCapacityBits(MAX_VERSION) - 4 - countBits(MAX_VERSION)) / 8);
  }

  // ---- UTF-8 encoding (no TextEncoder dependency) ----------------------
  function utf8Bytes(text) {
    var bytes = [], s = String(text);
    for (var i = 0; i < s.length; i++) {
      var cp = s.charCodeAt(i);
      if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < s.length) {
        var lo = s.charCodeAt(i + 1);
        if (lo >= 0xdc00 && lo <= 0xdfff) {
          cp = 0x10000 + ((cp - 0xd800) << 10) + (lo - 0xdc00);
          i++;
        } else {
          cp = 0xfffd; // lone surrogate -> U+FFFD, like TextEncoder
        }
      } else if (cp >= 0xdc00 && cp <= 0xdfff) {
        cp = 0xfffd;
      }
      if (cp < 0x80) {
        bytes.push(cp);
      } else if (cp < 0x800) {
        bytes.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
      } else if (cp < 0x10000) {
        bytes.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
      } else {
        bytes.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f),
                   0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
      }
    }
    return bytes;
  }

  // ---- Galois field GF(256), primitive polynomial x^8+x^4+x^3+x^2+1 ---
  var GF_EXP = new Array(512), GF_LOG = new Array(256);
  (function () {
    var x = 1;
    for (var i = 0; i < 255; i++) {
      GF_EXP[i] = x; GF_LOG[x] = i;
      x <<= 1;
      if (x & 0x100) x ^= 0x11d;
    }
    for (var j = 255; j < 512; j++) GF_EXP[j] = GF_EXP[j - 255];
  })();
  function gfMul(a, b) {
    return (a === 0 || b === 0) ? 0 : GF_EXP[GF_LOG[a] + GF_LOG[b]];
  }

  // Reed-Solomon: generator polynomial of the given degree, then the
  // remainder of data * x^degree divided by it (the EC codewords).
  function rsDivisor(degree) {
    var result = new Array(degree).fill(0);
    result[degree - 1] = 1;
    var root = 1;
    for (var i = 0; i < degree; i++) {
      for (var j = 0; j < result.length; j++) {
        result[j] = gfMul(result[j], root);
        if (j + 1 < result.length) result[j] ^= result[j + 1];
      }
      root = gfMul(root, 0x02);
    }
    return result;
  }
  function rsRemainder(data, divisor) {
    var result = new Array(divisor.length).fill(0);
    for (var i = 0; i < data.length; i++) {
      var factor = data[i] ^ result.shift();
      result.push(0);
      for (var j = 0; j < divisor.length; j++) {
        result[j] ^= gfMul(divisor[j], factor);
      }
    }
    return result;
  }

  // ---- Data bit stream -> padded data codewords ------------------------
  function makeDataCodewords(bytes, version) {
    var capacity = dataCapacityBits(version);
    var bits = [];
    function append(value, length) {
      for (var i = length - 1; i >= 0; i--) bits.push((value >>> i) & 1);
    }
    append(0x4, 4);                       // byte mode indicator 0100
    append(bytes.length, countBits(version));
    for (var i = 0; i < bytes.length; i++) append(bytes[i], 8);
    // Terminator and padding to a byte boundary, then pad bytes.
    var terminator = Math.min(4, capacity - bits.length);
    for (var t = 0; t < terminator; t++) bits.push(0);
    while (bits.length % 8 !== 0) bits.push(0);
    for (var pad = 0xec; bits.length < capacity; pad ^= 0xec ^ 0x11) {
      append(pad, 8);
    }
    var codewords = [];
    for (var k = 0; k < bits.length; k += 8) {
      var byte = 0;
      for (var b = 0; b < 8; b++) byte = (byte << 1) | bits[k + b];
      codewords.push(byte);
    }
    return codewords;
  }

  // Split into blocks, compute EC per block, interleave data then EC.
  function addEccAndInterleave(data, version) {
    var ecLen = ECC_TABLE_M[version][0], groups = ECC_TABLE_M[version][1];
    var divisor = rsDivisor(ecLen);
    var blocks = [], offset = 0, maxDataLen = 0;
    for (var g = 0; g < groups.length; g++) {
      for (var n = 0; n < groups[g][0]; n++) {
        var blockData = data.slice(offset, offset + groups[g][1]);
        offset += groups[g][1];
        maxDataLen = Math.max(maxDataLen, blockData.length);
        blocks.push({ data: blockData, ecc: rsRemainder(blockData, divisor) });
      }
    }
    var result = [];
    for (var i = 0; i < maxDataLen; i++) {
      for (var b1 = 0; b1 < blocks.length; b1++) {
        if (i < blocks[b1].data.length) result.push(blocks[b1].data[i]);
      }
    }
    for (var j = 0; j < ecLen; j++) {
      for (var b2 = 0; b2 < blocks.length; b2++) result.push(blocks[b2].ecc[j]);
    }
    return result;
  }

  // ---- Matrix construction ---------------------------------------------
  function getBit(value, index) { return ((value >>> index) & 1) !== 0; }

  function buildMatrix(version, finalCodewords) {
    var size = version * 4 + 17;
    var modules = [], isFunction = [];
    for (var y = 0; y < size; y++) {
      modules.push(new Array(size).fill(false));
      isFunction.push(new Array(size).fill(false));
    }
    function setFunction(x, y, dark) {
      if (0 <= x && x < size && 0 <= y && y < size) {
        modules[y][x] = dark;
        isFunction[y][x] = true;
      }
    }

    // Timing patterns (finder patterns drawn over them below).
    for (var i = 0; i < size; i++) {
      setFunction(6, i, i % 2 === 0);
      setFunction(i, 6, i % 2 === 0);
    }
    // Finder patterns with separators, at three corners.
    function drawFinder(cx, cy) {
      for (var dy = -4; dy <= 4; dy++) {
        for (var dx = -4; dx <= 4; dx++) {
          var dist = Math.max(Math.abs(dx), Math.abs(dy));
          setFunction(cx + dx, cy + dy, dist !== 2 && dist !== 4);
        }
      }
    }
    drawFinder(3, 3);
    drawFinder(size - 4, 3);
    drawFinder(3, size - 4);
    // Alignment patterns (skipping the three finder corners).
    var centers = ALIGNMENT_CENTERS[version];
    for (var a = 0; a < centers.length; a++) {
      for (var b = 0; b < centers.length; b++) {
        var skip = (a === 0 && b === 0) ||
                   (a === 0 && b === centers.length - 1) ||
                   (a === centers.length - 1 && b === 0);
        if (skip) continue;
        for (var dy2 = -2; dy2 <= 2; dy2++) {
          for (var dx2 = -2; dx2 <= 2; dx2++) {
            var dist2 = Math.max(Math.abs(dx2), Math.abs(dy2));
            setFunction(centers[b] + dx2, centers[a] + dy2, dist2 !== 1);
          }
        }
      }
    }
    // Reserve format-information areas (real bits drawn per mask below).
    drawFormatBits(modules, isFunction, size, 0);
    // Version information for versions >= 7 (two 6x3 blocks).
    if (version >= 7) {
      var rem = version;
      for (var v = 0; v < 12; v++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
      var versionBits = (version << 12) | rem;
      for (var k = 0; k < 18; k++) {
        var bit = getBit(versionBits, k);
        setFunction(size - 11 + (k % 3), Math.floor(k / 3), bit);
        setFunction(Math.floor(k / 3), size - 11 + (k % 3), bit);
      }
    }

    // Place data bits in the two-column zigzag from the bottom right,
    // skipping the vertical timing column (x = 6).
    var totalBits = finalCodewords.length * 8 + REMAINDER_BITS[version];
    var bitIndex = 0;
    for (var right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (var vert = 0; vert < size; vert++) {
        for (var j = 0; j < 2; j++) {
          var x = right - j;
          var upward = ((right + 1) & 2) === 0;
          var yy = upward ? size - 1 - vert : vert;
          if (!isFunction[yy][x] && bitIndex < totalBits) {
            var dark = false;
            if (bitIndex < finalCodewords.length * 8) {
              dark = getBit(finalCodewords[bitIndex >>> 3], 7 - (bitIndex & 7));
            } // remainder bits stay light (0)
            modules[yy][x] = dark;
            bitIndex++;
          }
        }
      }
    }
    return { modules: modules, isFunction: isFunction, size: size };
  }

  function drawFormatBits(modules, isFunction, size, mask) {
    // Level M indicator bits are 00; 5 data bits = level bits + mask.
    var data = (0x0 << 3) | mask;
    var rem = data;
    for (var i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    var bits = ((data << 10) | rem) ^ 0x5412;
    function set(x, y, dark) {
      modules[y][x] = dark;
      if (isFunction) isFunction[y][x] = true;
    }
    for (var a = 0; a <= 5; a++) set(8, a, getBit(bits, a));
    set(8, 7, getBit(bits, 6));
    set(8, 8, getBit(bits, 7));
    set(7, 8, getBit(bits, 8));
    for (var b = 9; b < 15; b++) set(14 - b, 8, getBit(bits, b));
    for (var c = 0; c < 8; c++) set(size - 1 - c, 8, getBit(bits, c));
    for (var d = 8; d < 15; d++) set(8, size - 15 + d, getBit(bits, d));
    set(8, size - 8, true); // dark module
  }

  // ---- Masking and penalty scoring --------------------------------------
  function maskBit(mask, x, y) {
    switch (mask) {
      case 0: return (x + y) % 2 === 0;
      case 1: return y % 2 === 0;
      case 2: return x % 3 === 0;
      case 3: return (x + y) % 3 === 0;
      case 4: return (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0;
      case 5: return ((x * y) % 2) + ((x * y) % 3) === 0;
      case 6: return (((x * y) % 2) + ((x * y) % 3)) % 2 === 0;
      case 7: return (((x + y) % 2) + ((x * y) % 3)) % 2 === 0;
      default: throw new Error('invalid mask ' + mask);
    }
  }
  function applyMask(modules, isFunction, size, mask) {
    for (var y = 0; y < size; y++) {
      for (var x = 0; x < size; x++) {
        if (!isFunction[y][x] && maskBit(mask, x, y)) {
          modules[y][x] = !modules[y][x];
        }
      }
    }
  }
  function penaltyScore(m) {
    var size = m.length, score = 0, x, y, run, color;
    // Rule 1: runs of >= 5 same-colour modules in rows and columns.
    for (y = 0; y < size; y++) {
      run = 1; color = m[y][0];
      for (x = 1; x < size; x++) {
        if (m[y][x] === color) { run++; }
        else { if (run >= 5) score += 3 + (run - 5); run = 1; color = m[y][x]; }
      }
      if (run >= 5) score += 3 + (run - 5);
    }
    for (x = 0; x < size; x++) {
      run = 1; color = m[0][x];
      for (y = 1; y < size; y++) {
        if (m[y][x] === color) { run++; }
        else { if (run >= 5) score += 3 + (run - 5); run = 1; color = m[y][x]; }
      }
      if (run >= 5) score += 3 + (run - 5);
    }
    // Rule 2: 2x2 blocks of the same colour.
    for (y = 0; y < size - 1; y++) {
      for (x = 0; x < size - 1; x++) {
        if (m[y][x] === m[y][x + 1] && m[y][x] === m[y + 1][x] &&
            m[y][x] === m[y + 1][x + 1]) score += 3;
      }
    }
    // Rule 3: finder-like pattern 1011101 with four light modules beside it.
    function isFinderLike(line, i) {
      var pattern = [1, 0, 1, 1, 1, 0, 1];
      for (var k = 0; k < 7; k++) if ((line[i + k] ? 1 : 0) !== pattern[k]) return false;
      var lightBefore = i >= 4 && !line[i - 1] && !line[i - 2] && !line[i - 3] && !line[i - 4];
      var lightAfter = i + 11 <= size && !line[i + 7] && !line[i + 8] &&
                       !line[i + 9] && !line[i + 10];
      return lightBefore || lightAfter;
    }
    for (y = 0; y < size; y++) {
      for (x = 0; x + 7 <= size; x++) if (isFinderLike(m[y], x)) score += 40;
    }
    for (x = 0; x < size; x++) {
      var column = [];
      for (y = 0; y < size; y++) column.push(m[y][x]);
      for (y = 0; y + 7 <= size; y++) if (isFinderLike(column, y)) score += 40;
    }
    // Rule 4: deviation of the dark-module ratio from 50%.
    var dark = 0;
    for (y = 0; y < size; y++) {
      for (x = 0; x < size; x++) if (m[y][x]) dark++;
    }
    var percent = (dark * 100) / (size * size);
    score += Math.floor(Math.abs(percent - 50) / 5) * 10;
    return score;
  }

  // ---- Public API --------------------------------------------------------
  // qrMatrix(text) -> 2D boolean array, modules[y][x], true = dark.
  // No quiet zone is included; qrSvg adds one.
  function qrMatrix(text) {
    var bytes = utf8Bytes(text);
    var version = 0;
    for (var v = 1; v <= MAX_VERSION; v++) {
      if (4 + countBits(v) + bytes.length * 8 <= dataCapacityBits(v)) {
        version = v;
        break;
      }
    }
    if (version === 0) {
      throw new RangeError(
        'qr: input is ' + bytes.length + ' UTF-8 bytes; maximum supported is ' +
        maxBytes() + ' bytes (version 10, error-correction level M)');
    }
    var data = makeDataCodewords(bytes, version);
    var finalCodewords = addEccAndInterleave(data, version);
    var built = buildMatrix(version, finalCodewords);
    var modules = built.modules, isFunction = built.isFunction, size = built.size;

    // Try every mask, keep the lowest penalty score.
    var bestMask = 0, bestPenalty = Infinity;
    for (var mask = 0; mask < 8; mask++) {
      applyMask(modules, isFunction, size, mask);
      drawFormatBits(modules, null, size, mask);
      var penalty = penaltyScore(modules);
      if (penalty < bestPenalty) { bestPenalty = penalty; bestMask = mask; }
      applyMask(modules, isFunction, size, mask); // undo (XOR is its own inverse)
    }
    applyMask(modules, isFunction, size, bestMask);
    drawFormatBits(modules, null, size, bestMask);
    return modules;
  }

  // qrSvg(text, size) -> inline SVG string: black modules on white,
  // with a 4-module quiet zone. `size` is the width/height in px
  // (default 256); the viewBox keeps it crisp at any display size.
  function qrSvg(text, size) {
    var modules = qrMatrix(text);
    var n = modules.length, quiet = 4, total = n + quiet * 2;
    var px = (typeof size === 'number' && size > 0) ? Math.round(size) : 256;
    var path = '';
    for (var y = 0; y < n; y++) {
      var x = 0;
      while (x < n) {
        if (!modules[y][x]) { x++; continue; }
        var start = x;
        while (x < n && modules[y][x]) x++;
        var len = x - start;
        path += 'M' + (start + quiet) + ' ' + (y + quiet) +
                'h' + len + 'v1h-' + len + 'z';
      }
    }
    return '<svg xmlns="http://www.w3.org/2000/svg" width="' + px +
      '" height="' + px + '" viewBox="0 0 ' + total + ' ' + total +
      '" shape-rendering="crispEdges" role="img" aria-label="QR code">' +
      '<rect width="' + total + '" height="' + total + '" fill="#ffffff"/>' +
      '<path d="' + path + '" fill="#000000"/></svg>';
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { qrSvg: qrSvg, qrMatrix: qrMatrix };
  }
  if (global) {
    global.qrSvg = qrSvg;
    global.qrMatrix = qrMatrix;
  }
})(typeof window !== 'undefined' ? window : null);
