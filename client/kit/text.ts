/** Keeps the beginning and the end, which tell two paths apart. */
export function shortenMiddle(text: string, length = 40): string {
  const letters = [...text];
  if (letters.length <= length) return text;
  const end = Math.ceil((length - 1) * 0.6);
  return `${letters.slice(0, length - 1 - end).join("")}…${letters.slice(-end).join("")}`;
}
