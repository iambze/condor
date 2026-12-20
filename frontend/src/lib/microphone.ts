/** Asking the browser for the microphone, and saying why it failed. */
/**
 * Why the microphone cannot even be asked for here, or null when it can.
 */
export function microphoneUnavailable(
  secure: boolean = typeof window !== "undefined" && window.isSecureContext,
  media: MediaDevices | undefined = typeof navigator !== "undefined" ? navigator.mediaDevices : undefined,
): string | null {
  if (!secure) {
    return "The microphone needs a secure page: open the dashboard over HTTPS (or on localhost).";
  }
  if (!media?.getUserMedia) return "This browser does not give pages access to a microphone.";
  return null;
}

/** What went wrong asking for the microphone, said as the browser reported it. */
export function microphoneErrorMessage(err: unknown): string {
  const name = err instanceof Error || err instanceof DOMException ? err.name : "";
  switch (name) {
    case "NotAllowedError":
    case "SecurityError":
      return "Microphone access denied — allow it in the browser's site settings (the icon left of the address).";
    case "NotFoundError":
    case "OverconstrainedError":
      return "No microphone found on this device.";
    case "NotReadableError":
    case "AbortError":
      return "The microphone is in use by another app, or could not be started.";
    default:
      return err instanceof Error && err.message ? `Could not start the microphone: ${err.message}` : "Could not start the microphone.";
  }
}
