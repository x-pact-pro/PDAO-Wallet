# Android Google Play candidate 1.0.743

Google Play rejected the previously supplied 1.0.742 bundle because version code `100000742` has already been used. The original candidate remains preserved at `/home/x-pact/Desktop/PDAO-Wallet-Android-1.0.742-Signed-Candidate/`.

Main CI run 741 produced 1.0.742. The next Main CI run (742) resolves to 1.0.743 and version code `100000743` using the existing `scripts/release-version.mjs` mapping. The one-source client release signs the Android candidate with the configured Android upload key. Google Play submission remains manual; this handoff does not authorize publishing a track.

Before upload, verify the new AAB has package `com.pdaowallet`, version `1.0.743`, version code `100000743`, the expected Play upload certificate, and a recorded SHA-256. Keep the new candidate in a separate Desktop directory and preserve the consumed 1.0.742 package.
