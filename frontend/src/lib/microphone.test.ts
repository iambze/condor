import { describe, expect, it } from "vitest";

import { microphoneErrorMessage, microphoneUnavailable } from "./microphone";

const media = { getUserMedia: () => Promise.resolve() } as unknown as MediaDevices;

describe("microphone errors", () => {
  it("says the page needs HTTPS rather than that access was denied", () => {
    expect(microphoneUnavailable(false, undefined)).toMatch(/HTTPS/);
    expect(microphoneUnavailable(false, undefined)).not.toMatch(/denied/);
  });

  it("lets a secure page with a microphone API through", () => {
    expect(microphoneUnavailable(true, media)).toBeNull();
    expect(microphoneUnavailable(true, undefined)).toMatch(/does not give pages access/);
  });

  it("names what the browser reported", () => {
    const err = (name: string) => Object.assign(new Error("x"), { name });
    expect(microphoneErrorMessage(err("NotAllowedError"))).toMatch(/denied/);
    expect(microphoneErrorMessage(err("NotFoundError"))).toMatch(/No microphone/);
    expect(microphoneErrorMessage(err("NotReadableError"))).toMatch(/in use/);
    expect(microphoneErrorMessage(new Error("boom"))).toBe("Could not start the microphone: boom");
  });
});
