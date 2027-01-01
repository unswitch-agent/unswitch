# Contributing

Contributions are welcome — whether you are adding a new declarative skill, building a plugin, translating the interface into another language, or improving the core harness.

## Prerequisites

You need these to work on a clone. An installed Unswitch brings its own Node.js.

- **Node.js LTS** at least 22.24.0, 24.24.0 or 26.15.0 on the corresponding major line
- **npm** (bundled with Node)

## Development Setup

```bash
ONNXRUNTIME_NODE_INSTALL_CUDA=skip npm ci
npm run build:guest
# Optional: build local offline LLM runner and Local privacy check binary
npm run build:local-llm
npm run build:reviewer
export UNSWITCH_DATA_DIR="$PWD/.data-dev"
npm run dev
```

See [Building and testing the agent guest](#building-and-testing-the-agent-guest) below for the guest build prerequisites (`npm run build:guest` is required before agent turns or tests can launch the Gondolin VM). Open the `http://127.0.0.1:5173/#k=…` link printed in the terminal. This shell now uses the ignored `.data-dev/` folder. On PowerShell, set `$env:UNSWITCH_DATA_DIR = "$PWD/.data-dev"` before starting. Set the override in every development shell. Without it, development opens the installed application profile in macOS Application Support, Windows LocalAppData or the Linux XDG data directory. **Start over** resets the active profile, including chats and connections.

## Checks Before Opening a Pull Request

Run all verification commands and ensure they pass cleanly:

```bash
npm run test:locales  # Fast translation audit and focused tests, no guest build required
npm run check         # Runs oxlint, AST/security/PII/permission invariants, check-locales, typecheck, strict-core, and knip
npm run check:permissions-ui  # Exercises permission controls against the policy registry and saved settings
npm run check:pii     # Scans all tracked files for PII, local home paths, real tailnets, and forbidden binaries/env files
npm test              # Runs the full unit, integration, and OS-sandbox test suite under tests/
npm run build         # Verifies the production Vite bundle
```

Use `ui-heading`, `ui-label` and `ui-hint` from `src/design/tokens.css` for matching settings and permission text. Compact controls change spacing only. Use the shared type scale in rem so text follows the appearance setting. `npm run check:typography` runs as part of `npm run check`. CI also runs `UNSWITCH_TEST_CHROME=1 npm run check:required -- static-analysis` with Chrome installed. It compares the rendered IMAP read and change options at both viewport widths and all three text sizes, and follows a synthetic Google sign-in through its popup.

Reuse the existing editor for each permission. A checked switch grants access. Use explicit choices for approval requirements. When adding a new permission, register its editor in `scripts/permission-ui-check.ts` and test the displayed state, saved rule and revocation. Both the static check and `check:permissions-ui` run in `npm run check`.

Run `npm run bench:tokens` to compare the full and request-specific tool catalogs on synthetic chats. This check estimates the system prompt and tool schemas with the harness estimator. It excludes history, the optional code workspace, provider formatting, caching and output tokens. The input budgets also run in `npm run check`.

Running `npm ci` / `npm install` automatically activates the repo's `.githooks/pre-commit` and `.githooks/pre-push` guards (via `core.hooksPath = .githooks`) to catch PII, accidental screenshots/dumps, and secrets before commits leave your machine. Maintainers can additionally enforce GitHub noreply commit emails locally with `git config --local unswitch.requireNoreplyEmail true`.

CI fails a pull request if Claude signed one of its commits or if a commit message has Claude's co-author line, session link or footer. `scripts/check-attribution.mjs` names the commits to reword.

### Policy kernel changes

Edit host file and Note rules in `server/files/rules.mjs`, declarative connector policy tables in `shared/connector-policy-tables.mjs`, and the approval-card registries in `shared/consent-registry.ts`, `shared/browser-navigation.ts` and `shared/types/settings.ts`. The build generates Rust tables (`host_rules.generated.rs`, `connector_rules.generated.rs` and `card_rules.generated.rs`) from those registries, generates the JavaScript types and validators from the Rust types, and rebuilds the WebAssembly module and SHA-256 digest. For byte-for-byte checks and updates to the shipped module, use the CI compiler host (Apple Silicon macOS, `aarch64-apple-darwin`). Linux builds with the same Rust version can produce different bytes. All supported hosts run the application tests against the committed module.

```bash
rustup toolchain install 1.100.1 --profile minimal --target wasm32-unknown-unknown
export RUSTUP_TOOLCHAIN=1.100.1
cargo fetch --manifest-path rust/Cargo.toml --locked
npm run build:policy-kernel
npm run check:policy-kernel
```

Commit the generated tables, WASM and digest with their source changes.

The finite decision cores have exhaustive tables summarized in `formal/decision-tables.json`. After an intended behavior change, run `npm run update:decision-tables` and review the changed counts. CI posts the exact input classes that changed. The browser tables list input classes instead of raw inputs: `browser_review_domain.rs` defines the classes, and Kani proves that every input is decided like its class.

`formal/tool-policy-manifest.json` records each tool's policy hooks and the kernel decisions its review can reach. `tools` lists what a model can be offered, and `internalCalls` lists the calls the app makes itself through `callAdapter`, each with the code that decides whether it may run (`policyOwners`). The check compares both lists with every tool the source defines and fails when either has one the other lacks. A new internal call needs an owner in `scripts/tool-entry-points.ts` and an allowed and a refused example in `tests/tool-entry-points.test.ts`. An empty `reviewKernelDecisions` list means the review is TypeScript only, and `dynamic` marks a review passed in as a value that the analysis cannot follow. Run `npm run update:tool-manifest` after changing a tool and review the difference. Decisions made by the broker and the file worker are listed as call sites in `formal/invariants.json`. To run the additional CI checks locally, install Kani and Quint once.

```bash
cargo install --locked kani-verifier --version 0.68.0
cargo kani setup
npm install -g @informalsystems/quint@0.35.0
npm run verify:policy-kernel
npm run check:formal
```

Kani checks the specific Rust properties and bounds in `rust/policy-kernel/src/kani_proofs.rs`. Quint runs deterministic scenarios, samples bounded traces of the models in `formal/quint/`, and verifies committed normalized ITF traces under `formal/quint/traces/` (which `tests/quint-trace-replay.test.ts` replays against the real TypeScript and WASM implementations on every host without Quint installed). After intentionally updating a Quint model, regenerate traces with `npm run check:formal -- --update-traces`. Keep the runtime tests for the JavaScript bridge, persistence failures and recovery in sync with these models.

## Code Organization Principles

1. **Keep core generic.** Domain-specific capabilities belong in `skills/` (zero-code workflows) or `plugins/` (code-backed `HarnessPlugin` modules), not hardcoded inside `server/` or `src/`.
2. **Keep files focused and acyclic.** Prefer small, single-responsibility modules without circular imports.
3. **Never bypass security gates.** Every model-callable tool — built-in, plugin, or custom MCP — must execute through `RunSession.gate()` so access levels, approval cards, and activity logs stay consistent.
4. **Keep UI strings localized.** Add UI keys to `src/locales/en/startup.ts` if the first screen can show them, and otherwise to `src/locales/en/later.ts`. Words for the Calendar, Inbox and Tasks pages go in `src/locales/pages/en.ts`. Runtime keys go in the appropriate `shared/locales/**/en.ts` catalog. Translate each key in every shipped locale.
5. **Centralize branding.** Read product names and defaults from `shared/brand.ts` rather than hardcoding brand strings.

## Common Contributions

- **Add a Skill:** Create `skills/<id>/SKILL.md` and a `skills/<id>/locales/<tag>.json` overlay for each translation. See [skills/README.md](skills/README.md).
- **Add a Plugin:** Create `plugins/<id>/` and register it in `plugins/index.ts` (and `src/app/plugins.ts` if it has a settings UI). See [plugins/README.md](plugins/README.md).
- **Add a language** by following the [translation checklist](docs/extending.md#2-adding-a-new-language-locale). Run `npm run test:locales` without building the guest VM.

## License & Community

Please follow our [Code of Conduct](CODE_OF_CONDUCT.md). By contributing, you agree that your contributions will be licensed under the [MIT License](LICENSE).

## Building and testing the agent guest

Run `npm ci` and `npm run build:guest` on a macOS or Linux builder before `npm test`. The builder needs Git, patch, tar, cpio, lz4, e2fsprogs, Rust 1.95 and Zig 0.17.0. Use QEMU for the host architecture for source tests. For the signed Apple Silicon release, build the pinned QEMU and its bundled libraries with `packaging/qemu/build.sh` before running the Mac packaging script. The QEMU builder uses Xcode command line tools, CMake, Meson, Ninja, pkg-config and Python 3. The build verifies its library source archives and compiles them for macOS 14. The installed release runs its bundled monitor. The build pins the Gondolin SDK, native daemon, guest helpers and init scripts together. The published npm CLI assembles the image. The runtime reads its local bundle under `server/guest/build/<platform>-<arch>`.

The Linux host needs bubblewrap with unprivileged user namespaces. On Ubuntu 24.04, AppArmor must allow the system `/usr/bin/bwrap` executable to create a user namespace and initialize its private network. An application-specific AppArmor profile can grant `userns,` to that executable while preserving the system-wide namespace restriction. A missing permission prevents production startup.

The patches in `packaging/guest` give host VM sockets stable private locations and let an unprivileged guest user open the virtual mount, preserve ownership of staged file data, discard failed final writes and recheck cached reads and file attributes. Test these behaviors before changing the Gondolin revision or dropping a patch.

On Windows, `install.ps1` manages a dedicated `Unswitch` WSL 2 distribution. Build its runtime archive on a Linux Docker builder with the matching guest bundle using `packaging/windows/build-wsl-runtime.sh`. For a local checkout, `install.ps1 -LocalRepo <path>` uses the prebuilt archive in `packaging/windows/build` when available. The user’s ordinary distro is independent. [WSL distribution import](https://learn.microsoft.com/en-us/windows/wsl/use-custom-distro)

For Windows ARM64 (including Snapdragon), build the guest and WSL archive on a Linux ARM64 builder with an ARM64 Node.js binary. The scripts choose the architecture from `process.arch`. Both x64 and ARM64 images need `ipxe-qemu` for QEMU's virtio network firmware. The release workflow publishes both WSL architectures with their matching guest and helper archives. To test an ARM64 archive copied from the builder, run this in PowerShell:

```powershell
.\install.ps1 -LocalRepo C:\path\to\unswitch -WslRootfs C:\path\to\unswitch-wsl-arm64.tar.gz
```

Run file and process policy tests on a machine able to start a real OS-confined process. Run the guest and production smoke checks. Release acceptance also covers protected desktop and voice reviews on supported hosts. Give tests disposable app state and dummy credentials through test fixtures. Live subscription tests use a separately authorized account and the CLI’s own sign-in.

## Release qualification

Update Node.js versions and official SHA-256 values in `packaging/toolchain-pins.json`, then run `node scripts/sync-installers.mjs` to regenerate installer pins and the macOS manifest. Every install and update on macOS and Linux moves to the version pinned there. Keep package engine ranges and workflow versions in sync. Run `npm run check` and the full test suite before tagging. Tag the release branch and merge it into `main` only after the release is public, as the [release checklist](docs/release-signing.md#release-checklist) describes.

The release workflow calls CI at the same revision and requires all prerequisite jobs to succeed. The Windows job pairs with the packaged app in its disposable managed WSL distro. When the repository variable `UNSWITCH_RELEASE_MACOS_RUNNER` is set to the label of an isolated, HVF-capable Apple Silicon runner dedicated to trusted release builds, tagged releases enforce a live macOS hypervisor boot (`UNSWITCH_CI_ALLOW_NO_HVF=0`); on GitHub's default virtualized `macos-latest` runner without HVF, bundle verification, Seatbelt, QEMU launch, packaging, and tests still run while live VM boots are covered on Linux and Windows WSL2. Keep release tags protected.

GitHub's Macs cannot start the guest, so the **Windows ARM64 runtime** job is the one that does it on ARM. It starts the guest inside the image that Windows on ARM gets, on a Linux ARM64 runner, in a container that stands in for WSL 2. The runner has no KVM, so the VM is emulated. A tagged release tests the archive it is about to publish. The job does not cover `install.ps1` or WSL itself: after changing the installer or the image, also install it on a Windows ARM64 computer.

Building the CUDA archive for NVIDIA cards takes almost an hour. A release therefore takes over the archive of the latest release, unless `server/local-llm/CMakeLists.txt`, `packaging/linux/build-cuda-runner.sh` or `shared/cuda-runner.mjs` changed since. Its digest then stays the same, so people keep the copy they have. To avoid the wait after changing one of these files, run the **Release Archives** workflow on `main` shortly before tagging. The release finds the new archive in the cache of `main`. If the build starts to use another file, add it to `CUDA_INPUTS` in `scripts/reuse-cuda-archive.mjs` and to the cache key in `release.yml`.

### How CI runs the tests

CI splits `npm test` into shards that run at the same time: three on Linux and Windows, two on macOS, where fewer runners are available. `scripts/run-tests.mjs` deals the test files out in name order. To repeat one shard locally, run `TEST_SHARD=2/3 npm test`. A shard cannot finish before its longest file, so split a file that takes more than about a minute. A file that has not exited after 10 minutes is stopped, and the log names it and what it still had open.

`main` takes changes through a merge queue. When a pull request is ready, choose **Merge when ready**. GitHub then runs CI on the pull request together with the latest `main` and anything ahead of it in the queue, and merges it if every required check passes. There is no need to update the branch first. A pull request that fails there leaves the queue, and its page links to the failed run.

Few macOS runners are available at once, so a pull request leaves the Mac jobs to the queue unless it needs them: macOS tests, packaging, the guest build and policy verification. It runs them when it changes native code, something those jobs build or verify, or a function that names `darwin`. `scripts/ci-pull-request.mjs` lists the inputs; add new ones there. The **macos-latest** check passes on a pull request that left them out, and its summary says so. The queue always runs them. To run them earlier, start the CI workflow by hand on your branch.

On Linux and Windows, a pull request runs only the tests it can affect: those that import a changed file, directly or through other files, or that name it. `scripts/affected-tests.mjs` works this out from the source, and the **Decide which jobs this run needs** job says how many it chose. It runs every test when a change touches shared setup such as `package-lock.json`, or a file that no test is known to use. The queue runs every test before anything reaches `main`, so a test missed on a pull request shows up there. If a test reads a file in a way the script cannot see, name the file's path in the test. To run chosen files the same way locally, use `TEST_ONLY="notes.test.ts mail-store.test.ts" npm test`.

Some tests skip themselves where they can't run, such as on a computer without Chrome or the Hosted Browser image, and a skipped test looks green. `scripts/required-tests.mjs` lists these tests and the CI job that has what they need. That job fails unless each one ran once and passed, so add a new test of this kind to the list. The **Hosted Browser session** job starts the real image in a VM. A pull request leaves it to the queue when it cannot affect one of its tests. To run the same tests locally, build the image once with `npm run build:browser-image`, then run `npm run check:required -- browser-linux`. CI keeps the last image that passed until a file that goes into it changes, and the scheduled run builds a new one, so an update of Chromium in Alpine is tested there first.

Each required platform check leaves an artifact named after the exact files it tested. The queue and `main` skip the tests of a system that already passed on the same files, and link to the run that passed. They run in full if the files differ, the pull request ran only some of them or came from a fork, or the lookup fails. `main` also runs them when `package-lock.json` changed, to refresh the npm caches. Releases and manual runs always run every test.

A workflow that reports a required check must also start on `merge_group`. Otherwise the queue waits for that check until it times out.

### Policy verification workflow

Register each Quint model, its invariants, mandatory scenarios and runtime replay file in `formal/invariants.json`. Include a deterministic success and rejection when extending an authorization protocol. Run `npm run check:formal -- --update-traces` and inspect changed transitions before committing. Replay tests read the checked-in traces. The nightly job changes the simulation seed and leaves those fixtures intact.

Run `npm run check:mutations` after fetching locked Rust dependencies. It verifies a clean baseline and checks that each deliberate regression fails its named assertion in a temporary workspace. Add a mutation when a critical fix depends on a new guard.

In CI, `check:mutations`, `check:cargo-mutants` and `verify:policy-kernel` take most of the policy job. A pull request, the merge queue or a push to `main` skips these three when the same inputs already passed, and still runs `check:policy-kernel`, `check:formal` and the evidence comparison. Releases, the scheduled run and manual runs always run everything. `scripts/policy-proof-key.mjs` lists the inputs and explains what is left out. When one of the three starts reading another file or using another tool, add it there. CI runs everything if it cannot compute the hash or find a recorded pass.

Change connector metadata in `shared/connector-policy-tables.mjs` and regenerate Rust and TypeScript with `npm run build:policy-kernel`. For incompatible wire changes bump `policy_abi_version` and the expected loader version together. Test unknown verdicts and bridge failures before accepting a new grant path.

### Approval lifecycle verification

A RunSession review authorizes one call ID. The kernel assembles the approved snapshot and the live one from facts the runtime observes, and compares the exact arguments, resolved target, read plan, connector policy, applicable disclosure provenance, schedule scope, task, task revision and execution mode. It refuses a call when the tool requires a target, read plan, disclosure or schedule scope that was not observed. The runtime owns observation, clock, cancellation and single-use consumption. A changed account enrollment, revoked and restored permission or edited task must invalidate a pending call. Avoid using task updatedAt as an authorization revision because run bookkeeping changes it.

For an outgoing disclosure, test an additional read from an existing source as well as a new source. At a broker boundary, count the frames sent before and after the change. A request that already left the process cannot be withdrawn by a later authorization check.

The account, disclosure and scheduled Quint models start after review. Every registered invariant is checked on all event sequences through depth three for those deterministic models. The combined model samples interleavings between two broker requests. Its replay uses an in-memory broker transport and the real RunSession and BrokerClient. Kani checks snapshot assembly and comparison over abstract binding values. It does not prove that adapters observed every relevant fact correctly.

Run `npm run check:authorization-mutations` in a Git checkout with dependencies installed. The command copies runtime sources and tests into a disposable directory, then requires a passing baseline and a named assertion failure for each change. Add a targeted mutation and mandatory trace when introducing a new authorization dimension. In CI, a pull request leaves this check to the merge queue unless it changes the code, tests or registry the check uses. A file named by a new mutation is included automatically.
