/**
 * Parses serial line format such as 8N1 into serial options.
 *
 * @param {string} line - Data bits, parity letter, stop bits (e.g. 8N1)
 * @returns {object} dataBits, parity, stopBits
 */
export default function serialLine(line) {
  if (typeof line !== 'string' || line.length !== 3) {
    throw new Error(`Serial line format must be three characters such as 8N1, got: ${line}`);
  }
  const dataBits = parseInt(line.charAt(0), 10);
  const parityLetter = line.charAt(1).toUpperCase();
  const stopBits = parseInt(line.charAt(2), 10);
  let parity = '';
  if (parityLetter === 'N') {
    parity = 'none';
  } else if (parityLetter === 'E') {
    parity = 'even';
  } else if (parityLetter === 'O') {
    parity = 'odd';
  }
  if (parity.length === 0 || Number.isNaN(dataBits) || Number.isNaN(stopBits)) {
    throw new Error(`Serial line format must be such as 8N1, got: ${line}`);
  }
  return { dataBits, parity, stopBits };
}
