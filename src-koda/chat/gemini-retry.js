function isGeminiServiceUnavailable(error) {
  const statuses = [
    error?.status,
    error?.statusCode,
    error?.code,
    error?.response?.status,
    error?.cause?.status,
    error?.cause?.code,
  ];
  return (
    statuses.some(
      (status) =>
        Number(status) === 503 ||
        (typeof status === "string" && status.toUpperCase() === "UNAVAILABLE")
    ) || /\b503\b/.test(String(error?.message || ""))
  );
}

function wait(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

export async function retryGemini503(
  operation,
  { onRetry = () => {}, sleep = wait } = {}
) {
  let attempt = 0;
  while (true) {
    try {
      return await operation();
    } catch (error) {
      if (!isGeminiServiceUnavailable(error)) throw error;

      attempt++;
      const delayMs = Math.min(60_000, 1000 * 2 ** Math.min(attempt - 1, 6));
      await onRetry({ attempt, delayMs, error });
      await sleep(delayMs);
    }
  }
}
