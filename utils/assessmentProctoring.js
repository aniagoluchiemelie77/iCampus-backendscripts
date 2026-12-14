export const assessProctoring = (input) => {
  const proctoringData =
    input && typeof input === "object" ? input : {};
  const identityStatus = String(proctoringData.entrySelfieUrl || "");
  const finalIdentityVerified = identityStatus.startsWith(
    "Verified Successfully",
  );
  const identityMismatches = Number(proctoringData.identityMismatches) || 0;
  const multipleFaceCount = Number(proctoringData.multipleFaceCount) || 0;
  const lookAwayCount = Number(proctoringData.lookAwayCount) || 0;
  const totalStrikes = Number(proctoringData.totalStrikes) || 0;
  const tabSwitchCount = Number(proctoringData.tabSwitchCount) || 0;
  const isImpersonator =
    identityStatus.startsWith("FRAUD_BLOCKED") || identityMismatches > 0;
  const identityUnverified = !finalIdentityVerified;
  const isFlagged =
    identityUnverified ||
    tabSwitchCount >= 3 ||
    totalStrikes >= 3 ||
    multipleFaceCount > 0 ||
    lookAwayCount > 0 ||
    identityMismatches > 0;
  const identityBlocked = identityUnverified || isImpersonator;
  const flagReasons = [
    isImpersonator && "Identity check did not match the student",
    identityUnverified &&
      !isImpersonator &&
      "Final identity verification was skipped or unavailable",
    tabSwitchCount >= 3 && "Left the test 3 or more times",
    totalStrikes >= 3 && "Three or more proctoring strikes",
    multipleFaceCount > 0 && "Another person appeared on camera",
    lookAwayCount > 0 && "Sustained head turn or repeated look-away detected",
  ].filter(Boolean);

  return {
    finalIdentityVerified,
    isImpersonator,
    identityBlocked,
    isFlagged,
    flagReasons,
    identityMismatches,
    multipleFaceCount,
    lookAwayCount,
    totalStrikes,
    tabSwitchCount,
    verificationStatus: isImpersonator
      ? "Impersonation_Detected"
      : finalIdentityVerified
        ? "Verified"
        : identityStatus.includes("Skipped")
          ? "Skipped_No_Avatar"
          : "Unverified_Camera_Failure",
  };
};
