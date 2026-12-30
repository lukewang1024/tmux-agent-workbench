// Coordinates of the first format-information copy, high bit first.
const formatCells = [[0, 8], [1, 8], [2, 8], [3, 8], [4, 8], [5, 8], [7, 8], [8, 8],
  [8, 7], [8, 5], [8, 4], [8, 3], [8, 2], [8, 1], [8, 0]];

function readCodewords(bits, version) {
  const reserved = version.buildFunctionPattern();
  const size = version.getDimensionForVersion();
  const words = new Uint8Array(version.getTotalCodewords());
  let offset = 0;
  let up = true;
  for (let right = size - 1; right > 0; right -= 2) {
    if (right === 6) right--; // Skip the vertical timing pattern.
    for (let row = 0; row < size; row++) {
      const y = up ? size - 1 - row : row;
      for (const x of [right, right - 1]) {
        if (reserved.get(x, y)) continue;
        if (offset < words.length * 8 && bits.get(x, y)) words[offset >> 3] |= 1 << (7 - offset % 8);
        offset++;
      }
    }
    up = !up;
  }
  return words;
}

function codewordsIntact(words, version, level, zxing) {
  const layout = version.getECBlocksForLevel(level);
  const parityWords = layout.getECCodewordsPerBlock();
  const blocks = layout.getECBlocks().flatMap((block) => {
    const count = block.getDataCodewords();
    return Array.from({ length: block.getCount() }, () => ({ count, bytes: new Int32Array(count + parityWords) }));
  });
  const longest = Math.max(...blocks.map(({ count }) => count));
  let offset = 0;
  for (let i = 0; i < longest; i++) {
    for (const { count, bytes } of blocks) if (i < count) bytes[i] = words[offset++];
  }
  const encoder = new zxing.ReedSolomonEncoder(zxing.GenericGF.QR_CODE_FIELD_256);
  for (const { bytes } of blocks) encoder.encode(bytes, parityWords);
  for (let i = 0; i < parityWords; i++) {
    for (const { count, bytes } of blocks) if (words[offset++] !== bytes[count + i]) return false;
  }
  return offset === words.length;
}

export function intactQR(matrix, zxing) {
  try {
    const size = matrix.length;
    const bits = new zxing.BitMatrix(size);
    for (const [y, row] of matrix.entries()) {
      for (const [x, dark] of row.entries()) if (dark) bits.set(x, y);
    }
    const format = formatCells.reduce((value, [x, y]) => (value << 1) | matrix[y][x], 0);
    const info = zxing.QRCodeDecoderFormatInformation.decodeFormatInformation(format, format);
    if (!info) return false;
    const mask = info.getDataMask();
    const level = info.getErrorCorrectionLevel();
    const version = zxing.QRCodeVersion.getProvisionalVersionForDimension(size);
    zxing.QRCodeDataMask.values.get(mask).unmaskBitMatrix(bits, size);
    const words = readCodewords(bits, version);
    if (!codewordsIntact(words, version, level, zxing)) return false;

    // Compare the complete symbol, including both format copies, function
    // patterns and remainder bits. A scanner could silently repair damage.
    const exact = new zxing.QRCodeByteMatrix(size, size);
    const stream = new zxing.BitArray();
    for (const word of words) stream.appendBits(word, 8);
    zxing.QRCodeMatrixUtil.buildMatrix(stream, level, version, mask, exact);
    return matrix.every((row, y) => row.every((dark, x) => dark === exact.get(x, y)));
  } catch {
    return false;
  }
}
