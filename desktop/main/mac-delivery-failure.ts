import type { DeliveryDiagnostic, DeliveryOperation } from '../shared/desktop-session-delivery.js';

class DesktopDeliveryError extends Error {
  constructor(readonly diagnostic: DeliveryDiagnostic) {
    super(diagnostic.operation + ' (' + diagnostic.code + ')');
  }
}

export function deliveryFailure(operation: DeliveryOperation, code: string) {
  return new DesktopDeliveryError({ operation, code });
}

export function diagnosticFor(error: unknown) {
  return error instanceof DesktopDeliveryError ? error.diagnostic : undefined;
}

export async function deliveryStep<T>(operation: DeliveryOperation, run: () => Promise<T>) {
  try {
    return await run();
  } catch (error) {
    if (error instanceof DesktopDeliveryError) throw error;
    const failure = error as { code?: unknown; name?: string; killed?: boolean; signal?: string };
    const code = Number.isInteger(failure?.code)
      ? 'STATUS_' + failure.code
      : typeof failure?.code === 'string' && /^E[A-Z0-9_]{1,25}$/.test(failure.code)
        ? failure.code
        : failure?.killed || failure?.name === 'TimeoutError'
          ? 'TIMEOUT'
          : 'REJECTED';
    throw deliveryFailure(operation, code);
  }
}
