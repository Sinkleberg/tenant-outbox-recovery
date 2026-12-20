# Tenant outbox recovery

![API retry test. After the response was lost, one inventory event still added seven units just once.](evidence/cover.png)

A deliberately interrupted inventory adjustment, traced from its first API request to its final stock effect. All IDs, tenants, quantities and failures in this example are fictional.

[Open the offline report](index.html) · [View the report image](evidence/recovery-report.png) · [Inspect the captured data](evidence/result.json)

## Buyer summary

I forced the API to exit after saving an inventory request but before replying. Retrying returned the original receipt. When the receiver later lost its response after adding seven units, replay left stock unchanged and preserved the other tenant’s records.

## What the run showed

| Check | Observed result |
|---|---|
| Request interrupted after commit | .NET process exited with code 73. The new inbox and pending outbox rows were present on disk before restart. |
| Repeat of the original request | HTTP 200 returned the same tenant-scoped receipt. Changing the payload with the same key returned 409. |
| Outbox write failed inside acceptance | An injected SQLite trigger aborted the outbox insert. HTTP 500 and independent readback showed no partial inbox or outbox row for that attempt. |
| Recovery and safe dispatch | An abandoned lease expired, its stale token was rejected, and competing redrive claims yielded HTTP 200 and 204. |
| Receiver lost its acknowledgement | Harbor `evt-0007` applied +7 units, then dropped the response. Redrive delivered it again and moved the outbox from blocked to sent without applying another adjustment. |
| Other tenant stayed isolated | Ridge also used `evt-0007`. Its rejected delivery remained blocked and its full scoped snapshot matched before and after Harbor’s replay. |

Across the scenario, 4 events were accepted, 5 delivery attempts reached the receiver, and 3 stock adjustments applied. Harbor ended at 5 units and Ridge at 4 for SKU `00417`. Ridge’s rejected +11 units remained unapplied. The independent check compares keys, effect values, delivery outcomes and tenant snapshots, so a matching group total alone cannot pass it.

## Run the same experiment

Requires Windows with its system SQLite library, .NET 8 SDK and runtime, Node.js 24 with its built-in SQLite and TypeScript type stripping, and Python 3.10 or newer. No package download is needed. Kestrel and the Node receiver each bind an ephemeral IPv4 loopback port. The scratch directory must be yours, writable, and separate from the review files. Every run leaves a fresh `outbox-*` folder there with two diagnostic databases.

In PowerShell from this folder, choose an existing base directory appropriate for local output or use the following local temporary directory:

```powershell
$scratch = Join-Path ([IO.Path]::GetTempPath()) "tenant-outbox-local"
[IO.Directory]::CreateDirectory($scratch) | Out-Null
$obj = Join-Path $scratch "obj"
$bin = Join-Path $scratch "bin"
$dotnet = (Get-Command dotnet).Source

& $dotnet restore --configfile NuGet.Config "-p:BaseIntermediateOutputPath=$obj/" -p:NuGetAudit=false
if ($LASTEXITCODE) { throw "Restore failed" }
& $dotnet build --no-restore "-p:BaseIntermediateOutputPath=$obj/" "-p:OutputPath=$bin/" -m:1 -nodeReuse:false -p:UseSharedCompilation=false
if ($LASTEXITCODE) { throw "Build failed" }

$result = Join-Path $scratch "result.json"
$dll = Join-Path $bin "RetryOutbox.dll"
$run = node --no-warnings exercise.mts $dotnet $dll $scratch $result | ConvertFrom-Json
if ($LASTEXITCODE) { throw "Scenario failed" }
python -B verify.py $result --db-dir $run.directory
python -B -m unittest -v
Get-FileHash -Algorithm SHA256 -LiteralPath $result, "evidence/result.json"
```

`exercise.mts` is the integration test and fixture driver. It starts and stops its two services, injects actual abrupt process exit and socket close, checks independent HTTP calls, and saves its checkpoints. `verify.py` supplies a separate literal oracle and can query both databases in SQLite read-only mode. The unit tests deliberately corrupt otherwise plausible evidence, including a same-total stock swap, missing delivery and wrong keyed effect.

To refresh a working copy of the report, copy a verified result to `evidence/result.json` and run `python -B verify.py evidence/result.json --browser-data evidence/report-data.js`. For the visual smoke test use an existing Playwright package and matching Chromium binary:

```powershell
node capture.mjs "<path to Playwright module>" "<path to Chromium executable>" "<output PNG>"
```

The smoke opens the file offline, checks desktop and mobile widths, exercises the tenant filter by keyboard and touch, and saves a 2880 × 1800 screenshot.

## Five-minute walkthrough

1. Open the report and find Harbor’s blocked-to-sent result. In the ledger, verify that Harbor `evt-0007` shows two deliveries but only +7 units of effect.
2. Switch to Ridge. Verify that `evt-0007` shows zero units and still reads Blocked, while `evt-0009` shows +4 units.
3. Expand the verification details and open the captured JSON. Compare `otherTenantBefore` with `otherTenantAfter`.
4. Run `python -B -m unittest -v` and find the passing negative control for a same-total inventory swap.

## Scope

This is a single-host failure and replay test with short wall-clock leases, deterministic fixture faults and four logical events. The toy API accepts only known fixture tenants and has no production authentication, authorization, transport security, scale test, scheduler, alerting or automatic operator policy. The Windows native library is a demo dependency. The exit simulates process loss after a completed commit, with no claim about machine power loss or distributed recovery. Delivery is intentionally repeatable and the receiver deduplicates effects by tenant and event ID. No production integration, paid engagement or customer data is represented.
