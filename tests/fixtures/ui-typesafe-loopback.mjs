// Redirect only synthetic TypeSafe smoke requests through the existing network fence.
export default function () {
  const guardedFetch = globalThis.fetch;
  const origin = new URL(process.env.BIFROST_TEST_ALLOWED_ORIGIN);
  if (origin.protocol !== "http:" || origin.hostname !== "127.0.0.1" || !origin.port) {
    throw new Error("TypeSafe smoke requires an exact loopback origin");
  }
  process.env.TYPESAFE_API_KEY = "fixture-only";
  globalThis.fetch = (input, init) => {
    if (input === "https://api.typesafe.ai/v1/systemone") {
      return guardedFetch(new URL("/v1/systemone", origin), init);
    }
    return guardedFetch(input, init);
  };
}
