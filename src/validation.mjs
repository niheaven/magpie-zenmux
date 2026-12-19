export function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isModelId(value) {
  return typeof value === "string" && /^[^\s/]+\/[^\s]+$/u.test(value);
}

export const text = (value) => (typeof value === "string" ? value.trim() : "");

export const number = (value) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;

export const positiveInteger = (value) =>
  Number.isSafeInteger(value) && value > 0 ? value : undefined;
