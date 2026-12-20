# Amplify release recovery

The production hostnames are served by domain app `d2iwf2bo6lci0r`, branch
`main`, in `us-east-1`. The release workflow uploads the retained, manifest-verified
GitHub CI ZIP directly. Source app `d1yr54h1b2l04l` can have older successful
builds and must not select the rollback version.

## Before production changes

`scripts/deploy-amplify-mirror.py` validates the candidate commit, ZIP checksum,
required files and custom header configuration. It reads the domain job history
and requires that no deployment is active. It downloads the latest successful
domain job's `DEPLOY.artifactsUrl` to a temporary directory, preserving the
original ZIP bytes and recording their SHA-256. Signed artifact URLs are not
printed or relied upon after this download.

The script retains the domain app's actual `customHeaders`. It compares the ZIP's
entry page, directly referenced JavaScript/CSS, runtime configuration and discovery
documents against both production hostnames. It also checks Help Center framing
headers and rechecks that the domain job and header configuration did not change
during capture. Missing artifacts, corrupt ZIPs, an active job or a live mismatch
stop the release before mutation. There is no fallback to an older source build.

## Recovery

The candidate ZIP is prepared and uploaded before headers change. An
unacknowledged `CreateDeployment` therefore leaves production unchanged: the
workflow fails, does not create a competing rollback, and requires inspecting
domain history before another attempt. There is no safe inferred job ID.

If mutation fails, the script tracks the candidate's created deployment ID even
when `StartDeployment` loses its response. It stops a still-active job, including
an uploaded but unstarted job, and waits for `SUCCEED`, `FAILED` or `CANCELLED`.
`CREATED` is an active state too. A failed stop request is reconciled against the
known job to handle a concurrent terminal transition or a lost stop response.
Unknown state or a stop timeout prevents a competing rollback and requires
operator investigation.

After checking that the retained ZIP is unchanged, recovery restores the previous
custom headers and uploads the retained ZIP through `CreateDeployment` and
`StartDeployment`. It waits for success and repeats the full public content and
Help Center header checks, including root and relative boot assets. The recovery
job is tracked too: a lost start response is followed by job ID without another
start request, and an unfinished restore job is stopped on recovery failure.
Recovery does not rebuild or depend on mutable Git branches. The original release
remains failed even if recovery succeeds. An unacknowledged recovery creation
requires manual investigation rather than a guessed cancellation or another job.

Release logs identify `previousDomainJob` and `previousWebSha256`. Manual Amplify
jobs need not have a Git commit ID, so the script does not invent `previousSha`.
Use the published release manifest to correlate a ZIP checksum with its source.

The workflow serializes deployments and separates web recovery into its own job,
after the backend succeeds. Whole-phase wall-clock limits are 10 minutes for
baseline capture, 35 for the candidate, 40 for recovery and 5 for recovery cleanup.
These limits interrupt SDK retries and HTTP reads as well as job polling. The
web step allows 95 minutes; its job allows 130 minutes including bounded setup
steps, and obtains a fresh two-hour, branch-scoped AWS session. Backend execution
cannot consume this recovery window. The IAM template grants
domain-only `ListJobs`, `GetJob`, `GetApp` and `StopJob` alongside the existing
domain deployment and header-update permissions. Obsolete source-app build
permissions are removed. Apply the reviewed IAM template before the first run
of this workflow revision.

## Validation and boundaries

Run from the repository root:

```sh
python3 scripts/test-deploy-amplify-mirror.py
python3 scripts/test-deploy-wallet-lambda.py
```

Tests cover manual-job selection, pagination, missing or corrupt artifacts,
stale live boot assets, concurrent baseline changes, lost start responses,
pending upload cancellation, terminal-state recovery ordering, timeout handling,
checksum checks, header restoration, full public verification and non-mutation
on invalid inputs. These are simulated failure tests; a healthy production site
is not deliberately broken to demonstrate rollback.

Manual deployments outside the serialized workflow must remain suspended during
a release. The recheck narrows the race window but is not an AWS-wide deployment
lock. If recovery also fails, inspect the candidate and retained domain job IDs
before running another deployment. Temporary files are removed when the process
exits; the original successful domain job remains the retained artifact source.

Wallet API and Agent Exchange deployments have separate recovery boundaries.
This web rollback does not roll back either backend or any database.

AWS API references:

- https://docs.aws.amazon.com/amplify/latest/APIReference/API_GetJob.html
- https://docs.aws.amazon.com/amplify/latest/APIReference/API_Step.html
- https://docs.aws.amazon.com/amplify/latest/APIReference/API_CreateDeployment.html
- https://docs.aws.amazon.com/amplify/latest/APIReference/API_StartDeployment.html
- https://docs.aws.amazon.com/amplify/latest/APIReference/API_StopJob.html
