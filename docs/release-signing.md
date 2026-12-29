# Publishing signed Unswitch releases

## What users verify

The initial trust decision is the source of the install instructions. The official website serves short, versioned download commands generated from the reviewed README. Each command downloads a tagged installer and checks its pinned SHA-256 digest before running it. Someone who can replace the initial instructions can change that digest. For independent verification, use a trusted copy of the tagged README.

The installers, the CLI, and the Settings update check authenticate the exact bytes of `release-manifest.json` with `release-manifest.json.sig`. The signature is binary RSA-3072 PKCS#1 v1.5 with SHA-256. The manifest binds the repository, version, tag, both installer digests, and the names and SHA-256 digests of all release archives. The Windows updater verifies the new PowerShell script before execution. List and archive checks still apply after signature verification. An unsigned feed cannot supply a version or a download link.

The public key in `packaging/release-key.pub` is SPKI PEM. To compare its fingerprint through a separate trusted channel, run the following from a trusted checkout.

```sh
openssl pkey -pubin -in packaging/release-key.pub -outform der | openssl dgst -sha256
```

The initial SHA-256 fingerprint is `ec2ffb9b943dd551dbe0390a30050647ce3368f9f4df1b74cfac100e596fab6a`. To check downloaded files independently, use that public key.

```sh
openssl dgst -sha256 -verify packaging/release-key.pub \
  -signature release-manifest.json.sig release-manifest.json
```

## Release identity

Only the publishing job needs cloud signing access. The workflow uses [direct Workload Identity Federation](https://github.com/google-github-actions/auth) to call [Cloud KMS](https://docs.cloud.google.com/kms/docs/create-validate-signatures). The private key stays in KMS. No cloud or GitHub credentials are distributed to users.

- Keep the signing pool dedicated to the release provider. The GitHub OIDC issuer is `https://token.actions.githubusercontent.com`. Restrict tokens to the numeric repository and owner IDs, exact repository name, push events, version tags, GitHub-hosted runners and the release workflow at the same ref. Exclude jobs delegated to other workflows.
- Map the numeric repository ID to `attribute.repository_id`. Grant that principal set `roles/cloudkms.signer` on the one asymmetric signing key. Protect release tags and review changes to the publishing workflow, installer generator, signing policy and key pins.
- Set repository variables `RELEASE_WIF_PROVIDER`, `RELEASE_KMS_PROJECT`, `RELEASE_KMS_LOCATION`, `RELEASE_KMS_KEYRING`, `RELEASE_KMS_KEY` and `RELEASE_KMS_VERSION`. Use the full provider resource name and a numeric key version. The algorithm is `RSA_SIGN_PKCS1_3072_SHA256`.
- Require the **README installs a public release** check on `main`, so a release PR cannot merge before its release is public.
- A release can take over the CUDA archive of the latest release. The workflow first checks that release's manifest signature with the pinned public key, and the archive against the digest in it. The archive's oldest attestation names the run that built it.
- Keep GitHub build attestations available for independent audits. Verification by end users does not contact the GitHub attestation service.

## Release checklist

The README on `main` is where people copy the install commands, so it names the previous release until the new one is public. The version change stays on a release branch: tag that branch, publish, then merge.

The README pins the two downloads for the tagged version. Before editing installers after publication, record that tag's version and verified installer hashes in the `published` field of `packaging/installer-pins.json`. The generator maintains `source` for the current checkout. A new package version uses its own installer hashes. Website generation requires the tagged files.

1. On a release branch, set the package version, describe it at the top of `RELEASE_NOTES.md` under `## v<version>` and run `node scripts/sync-installers.mjs`. The release page shows that text, followed by the pull requests since the version below it. Review the generated key pins, installer changes and README digests. Run the normal checks, commit the synchronized files and open the release PR. Every check should pass except **README installs a public release**, which fails until step 3. Do not merge or turn on auto-merge yet.
2. Tag the reviewed head of the release branch and push the tag. The workflow requires release qualification, compares both installers against the tagged checkout, signs the manifest and verifies the result locally before publication. Confirm that both installers, all archives, the manifest, its signature, and the checksum list are present.
3. Rerun the failed check on the release PR, or run `node scripts/sync-installers.mjs --public` on the branch. It downloads both public installers and compares them with the README pins without changing any file. Add the PR to the merge queue when it passes. The queue tests it with the latest `main`, so the branch needs no update. If `main` changed an installer in the meantime, the queue rejects the PR: update the branch, leave the tag where it is and record the new release in `published` as described above.
4. From the tagged checkout, run `node scripts/sync-installers.mjs --website ../unswitch-web` and repeat with `--check`. In `unswitch-web`, run `npm run sync-locales` and `npm run check` so every language page and `llms.txt` match the signed release. Test the generated scripts against the live tag on clean hosts without GitHub credentials. Deploy the website after those checks pass. Older clients can migrate by rerunning the verified installer once.
5. On failure, leave the release PR unmerged and the existing site and installation in place. Check the tag, identity conditions, signing key version, pinned public key and the exact bytes of the published files. Never replace a missing signature with an unauthenticated checksum.

## Key changes

For a planned rotation, distribute the next public key through a release signed with the current key before enabling the new signer. This requires a transition release with explicit support for both keys. The current verifier pins one key. Changing the KMS version alone will stop publication. For a suspected compromise, disable signing, investigate releases and distribute a replacement installer through an independently trusted channel.
