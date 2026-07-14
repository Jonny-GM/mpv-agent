export const MAX_STATUS_CHARS = 240;
export const MAX_FINAL_MESSAGE_CHARS = 4000;
export const MAX_ERROR_CHARS = 1000;
export const MAX_APPROVAL_SUMMARY_CHARS = 500;
export const MAX_APPROVAL_DETAILS_CHARS = 2000;
export const MAX_TOOL_RESULT_BYTES = 16 * 1024;

export function boundedText(value, maxLength = MAX_ERROR_CHARS) {
  return [...String(value ?? "")].slice(0, maxLength).join("");
}

export function boundedFinalMessage(value) {
  const characters = [...String(value ?? "")];
  if (characters.length <= MAX_FINAL_MESSAGE_CHARS) return characters.join("");
  const candidate = characters.slice(0, MAX_FINAL_MESSAGE_CHARS - 1).join("");
  const boundary = candidate.search(/\s+\S*$/u);
  const clipped = boundary >= MAX_FINAL_MESSAGE_CHARS / 2
    ? candidate.slice(0, boundary).trimEnd()
    : candidate;
  return `${clipped}…`;
}

export function positiveInteger(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}
