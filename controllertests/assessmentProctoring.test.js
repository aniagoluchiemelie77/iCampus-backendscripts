import { assessProctoring } from "../utils/assessmentProctoring.js";

describe("assessProctoring", () => {
  it("accepts a verified submission with no proctoring violations", () => {
    const result = assessProctoring({
      entrySelfieUrl: "Verified Successfully (Match Confidence: 1)",
    });

    expect(result.finalIdentityVerified).toBe(true);
    expect(result.isImpersonator).toBe(false);
    expect(result.isFlagged).toBe(false);
  });

  it("does not pass a submission when final identity verification was skipped", () => {
    const result = assessProctoring({
      entrySelfieUrl: "Skipped: Missing baseline profile configuration picture.",
    });

    expect(result.finalIdentityVerified).toBe(false);
    expect(result.isFlagged).toBe(true);
    expect(result.flagReasons).toContain(
      "Final identity verification was skipped or unavailable",
    );
  });

  it("blocks a single mid-test identity mismatch and flags head-turn violations", () => {
    const result = assessProctoring({
      entrySelfieUrl: "Verified Successfully",
      identityMismatches: 1,
      lookAwayCount: 1,
      totalStrikes: 1,
    });

    expect(result.isImpersonator).toBe(true);
    expect(result.isFlagged).toBe(true);
    expect(result.flagReasons).toContain(
      "Identity check did not match the student",
    );
    expect(result.flagReasons).toContain(
      "Sustained head turn or repeated look-away detected",
    );
  });
});
