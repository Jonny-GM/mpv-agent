export const MAX_STATUS_CHARS = 240;
export const MAX_ERROR_CHARS = 1000;
export const MAX_APPROVAL_SUMMARY_CHARS = 500;
export const MAX_APPROVAL_DETAILS_CHARS = 2000;
export const MAX_TOOL_RESULT_BYTES = 16 * 1024;

export function boundedText(value, maxLength = MAX_ERROR_CHARS) {
  return String(value ?? "").slice(0, maxLength);
}

export function positiveInteger(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}
