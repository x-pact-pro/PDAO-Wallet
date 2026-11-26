# Local SOL 1×2 prover

Web, Chrome and Capacitor copy `public/spr-prover` into the wallet. Each user-approved Prepare opens a single-use session. The wallet checks the byte count and SHA-256 before and after gzip decompression. The opaque sandbox checks the raw digests again, starts a dedicated worker, and accepts a completed SDK witness over a private `MessagePort`. Its CSP blocks network connections and URL-based scripts. Chrome declares the sandbox page in the MV3 manifest. Web and Capacitor use the pinned document as `srcdoc`. Cancellation removes the frame and its worker.

The transfer session supports one native SOL input, positive private change and one private recipient. Self-withdrawal uses one native SOL input, positive private change to the sender, one dummy output and the public native SOL withdrawal leg. The wallet checks the intended recipient and settlement accounts before signing. It independently verifies the proof against the program verification key.

## Rebuild

Use Python 3.12 or later, Go 1.27.3, the tagged module's Go dependency cache and these two public inputs. `rebuild.py` verifies the archive, ceremony key, linked module file hashes, Go glue and final WASM. The compiler and dependency caches stay outside the wallet. [Tagged source archive](https://codeload.github.com/helius-labs/privacy-rings/tar.gz/abed9d6350f4524ad7486e94427a3025878b0633) · [Ceremony publication](https://github.com/helius-labs/privacy-rings/blob/abed9d6350f4524ad7486e94427a3025878b0633/docs/core-ceremony-publication.json) · [Published proving key](https://d3gbdb0egjwcw9.cloudfront.net/proving-keys/78751f5d1c591777/transfer_confidential_1_2.key)

```sh
python3 scripts/spr-prover/rebuild.py --source-archive /path/to/source.tgz \
  --key /path/to/transfer_confidential_1_2.key --go /path/to/go
node scripts/spr-prover/verify.mjs
```

The normal Web and Chrome builds run the asset verifier. To check a built release, pass its public directory and optionally its Chrome manifest to `verify.mjs`. The release lock contains both compressed and raw digests. The Go adapter calls the publisher's strict parser, prover and verifier. The wallet-specific bridge, worker guard and Go adapter extend the tagged source. The upstream audits describe their own revisions and scope.
