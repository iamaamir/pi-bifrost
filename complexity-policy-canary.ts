// Disposable gate canary. Never merge this file.
export function complexityPolicyCanary(value: number): number {
  if (value === 0) return 0;
  if (value === 1) return 1;
  if (value === 2) return 2;
  if (value === 3) return 3;
  if (value === 4) return 4;
  if (value === 5) return 5;
  if (value === 6) return 6;
  if (value === 7) return 7;
  if (value === 8) return 8;
  return sourceCyclomaticFallback(value);
}

export function sourceCognitiveCanary(value: number): number {
  if (value > 1) {
    if (value > 2) {
      if (value > 3) {
        if (value > 4) {
          if (value > 5) {
            return 100;
          }
        }
      }
    }
  }
  return sourceCognitiveFallback(value);
}

function sourceCyclomaticFallback(value: number): number {
  return value === 9 ? 9 : -1;
}

function sourceCognitiveFallback(value: number): number {
  return value === 0 ? 0 : -1;
}
