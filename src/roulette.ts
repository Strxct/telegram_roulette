export type RouletteBet =
  | { type: "red" }
  | { type: "black" }
  | { type: "green" }
  | { type: "number"; value: number };

const redNumbers = new Set([
  1, 3, 5, 7, 9, 12, 14, 16, 18, 19, 21, 23, 25, 27, 30, 32, 34, 36,
]);

export function spinWheel(): number {
  return Math.floor(Math.random() * 37);
}

export function colorOf(n: number): "red" | "black" | "green" {
  if (n === 0) return "green";
  return redNumbers.has(n) ? "red" : "black";
}

export function parseBet(input: string): RouletteBet | null {
  const normalized = input.trim().toLowerCase();
  if (normalized === "red") return { type: "red" };
  if (normalized === "black") return { type: "black" };
  if (normalized === "green") return { type: "green" };

  const asNumber = Number(normalized);
  if (Number.isInteger(asNumber) && asNumber >= 0 && asNumber <= 36) {
    return { type: "number", value: asNumber };
  }
  return null;
}

export function isWin(result: number, bet: RouletteBet): boolean {
  if (bet.type === "number") return result === bet.value;
  if (bet.type === "green") return result === 0;
  return colorOf(result) === bet.type;
}

export function payoutMultiplier(bet: RouletteBet): number {
  if (bet.type === "number") return 35;
  if (bet.type === "green") return 4;
  return 1.5;
}

const frames = [
  "⚫⚫⚫⚫⚫",
  "🔴⚫⚫⚫⚫",
  "⚫🔴⚫⚫⚫",
  "⚫⚫🔴⚫⚫",
  "⚫⚫⚫🔴⚫",
  "⚫⚫⚫⚫🔴",
];

export function rouletteFrame(step: number): string {
  return frames[step % frames.length];
}

export function rouletteSpinAnimation(result: number, step: number): string {
  // Show a wheel with numbers and highlight the result position with animation
  const wheelNumbers = Array.from({ length: 37 }, (_, i) => i);
  const highlightIndex = (result + step * 5) % 37; // Scroll through numbers

  // Create a visual representation of where the result lands
  const getEmoji = (num: number) => {
    if (num === highlightIndex) return "🎯"; // Highlight current position
    if (num === result) return "✨"; // Show final result
    return num === 0 ? "🟢" : num % 2 === 0 ? "⚫" : "🔴";
  };

  // Show a subset of numbers around the highlight
  let display = "🎡 Spinning: ";
  for (
    let i = Math.max(0, highlightIndex - 2);
    i <= Math.min(36, highlightIndex + 2);
    i++
  ) {
    display += getEmoji(i);
  }

  return display;
}
