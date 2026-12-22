# AGENTS.md

`@yarkivaev/scada` is factory-agnostic. Supply plant-specific identifiers, runtime policy, deployment settings, and business rules through the application. Use fictional installations and identifiers in examples and tests.

Opaque operation kinds and generic ports (`latestForMachine`, list/upsert/stream) are fine. See `README.md` § Package boundary and `CLAUDE.md`.

The shared collector runtime lives under `src/`. The Scala stream processor lives in `stream-processing/`; plant profiles supply their own classifier and configuration.

## Control plane boundary

Reserve control etcd for infrastructure management. Keep collection, processing
and delivery state out of the entire control cluster, including other prefixes.
Never use it as a fallback data store. For changes to collectors or failover,
check that control traffic and stored state stay bounded independently of data
volume and backlog. See [the architecture rule](docs/architecture/high-availability.md#control-plane-boundary).

## Local test execution

Do not start or use Docker, Docker Desktop, Docker Compose, Podman, or another
container runtime on this laptop. Do not connect to their local API sockets
directly or indirectly, including via Testcontainers, scripts, and IDE tasks.
Apply this rule to any subagent or delegated work using this laptop.

In SCADA and Operational Control, use `make test-fast` for local verification.
Use `make test-deep` from a clean checkout of the exact commit for full tests
on the GitLab VM. If the VM is unavailable or the fast suite lacks local
dependencies, report the blocker. Do not run the full suite locally or switch
to an ordinary CI pipeline as a fallback.

## Fast checks, deep tests and main

- Always run the project's fast checks before pushing, including after integrating main. Use `make test-fast` where provided. Keep local tests free of container runtimes and their sockets.
- On a branch, run deep tests only for changes you make. Record the tested commit and the successful run. If those changes passed and the only later change is merging or rebasing onto a green main, reuse that result. Verify the incoming main commit is green and no new edits were introduced, run fast checks and merge without repeating deep tests just because the SHA changed.
- Treat additional edits, including manual conflict fixes that change the code, as new work. Follow the project's deep-test procedure for those changes. Never claim a reused run tested the merged SHA.
- Watch the build and required pipeline for the actual merged commit on main. If it fails, diagnose and fix it immediately, run fast checks and push the fix directly to main when permitted. Respect branch protection, never force-push, and follow the repair through a green main. Release only a commit whose required checks passed.

## Testing and release policy

- Inspect the diff before pushing. Cover affected callers and shared contracts. Fix failures before pushing.
- Report exact commands, tested commits, pipeline results, any checks omitted and why. Missing dependencies or VM access are blockers.
- Never bypass mandatory checks with skip variables, manual tags or an unrelated green pipeline. Production releases must use the exact approved main commit.

- On the laptop run only `make test-fast`. Keep persistence, messaging, browser and integration tests on the GitLab VM.
- For broad changes use `make test-deep` on the GitLab VM from a clean checkout of the intended commit. Include the Scala release checks with JDK 21 there when applicable.
