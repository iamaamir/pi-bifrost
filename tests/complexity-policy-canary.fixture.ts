// Disposable gate canary. Never merge this file.
export function testCyclomaticCanary(value: number): number {
  if (value === 0) return 0;
  if (value === 1) return 1;
  if (value === 2) return 2;
  if (value === 3) return 3;
  if (value === 4) return 4;
  if (value === 5) return 5;
  if (value === 6) return 6;
  if (value === 7) return 7;
  if (value === 8) return 8;
  if (value === 9) return 9;
  if (value === 10) return 10;
  if (value === 11) return 11;
  if (value === 12) return 12;
  if (value === 13) return 13;
  return testCyclomaticFallback(value);
}

export function testCognitiveCanary(value: number): number {
  if (value === 1) return 1;
  if (value === 2) return 2;
  if (value === 3) return 3;
  if (value === 4) return 4;
  if (value === 5) return 5;
  if (value > 6) {
    if (value > 7) {
      if (value > 8) {
        if (value > 9) {
          if (value > 10) {
            return 100;
          }
        }
      }
    }
  }
  return testCognitiveFallback(value);
}

function testCyclomaticFallback(value: number): number {
  return value === 14 ? 14 : 100;
}

function testCognitiveFallback(value: number): number {
  return value === 0 ? 0 : -1;
}
